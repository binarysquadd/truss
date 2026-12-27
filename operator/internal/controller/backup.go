/*
Copyright 2026.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package controller

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

// CloudNativePG 1.32 removes its built-in object store support. The Barman Cloud plugin
// replaces it, and reads and writes the same files in the same place.
var (
	cnpgScheduledBackupGVK = schema.GroupVersionKind{Group: "postgresql.cnpg.io", Version: "v1", Kind: "ScheduledBackup"}
	barmanObjectStoreGVK   = schema.GroupVersionKind{Group: "barmancloud.cnpg.io", Version: "v1", Kind: "ObjectStore"}
)

const (
	barmanPlugin        = "barman-cloud.cloudnative-pg.io"
	barmanPluginMissing = "the Barman Cloud plugin for CloudNativePG is not installed (CRD barmancloud.cnpg.io)"
	cnpgMetricsPort     = "9187"
)

func newUnstructured(gvk schema.GroupVersionKind, namespace, name string) *unstructured.Unstructured {
	u := &unstructured.Unstructured{}
	u.SetGroupVersionKind(gvk)
	u.SetNamespace(namespace)
	u.SetName(name)
	return u
}

// desiredObjectStore builds the plugin's description of the bucket.
func (r *TrussInstanceReconciler) desiredObjectStore(ti *appsv1alpha1.TrussInstance) (*unstructured.Unstructured, error) {
	b := ti.Spec.Backup
	conf := map[string]any{
		"destinationPath": b.DestinationPath,
		"s3Credentials": map[string]any{
			"accessKeyId":     map[string]any{"name": b.ExistingSecret, "key": "ACCESS_KEY_ID"},
			"secretAccessKey": map[string]any{"name": b.ExistingSecret, "key": "SECRET_ACCESS_KEY"},
		},
	}
	if b.EndpointURL != "" {
		conf["endpointURL"] = b.EndpointURL
	}
	spec := map[string]any{"configuration": conf}
	if b.RetentionPolicy != "" {
		spec["retentionPolicy"] = b.RetentionPolicy
	}
	u := newUnstructured(barmanObjectStoreGVK, ti.Namespace, cnpgClusterName(ti))
	u.Object["spec"] = spec
	return u, controllerutil.SetControllerReference(ti, u, r.Scheme)
}

// desiredScheduledBackup builds the periodic base backup. CNPG uses a 6-field
// (seconds-first) cron.
func (r *TrussInstanceReconciler) desiredScheduledBackup(ti *appsv1alpha1.TrussInstance, plugin bool) (*unstructured.Unstructured, error) {
	schedule := ti.Spec.Backup.Schedule
	if schedule == "" {
		schedule = "0 0 2 * * *" // 02:00 daily
	}
	spec := map[string]any{
		"schedule":             schedule,
		"backupOwnerReference": "self",
		"cluster":              map[string]any{"name": cnpgClusterName(ti)},
	}
	if plugin {
		spec["method"] = "plugin"
		spec["pluginConfiguration"] = map[string]any{"name": barmanPlugin}
		// Nothing can be restored before the first base backup, so do not wait for the schedule.
		spec["immediate"] = true
	}
	u := newUnstructured(cnpgScheduledBackupGVK, ti.Namespace, cnpgClusterName(ti)+"-backup")
	u.Object["spec"] = spec
	return u, controllerutil.SetControllerReference(ti, u, r.Scheme)
}

// ensureObjectStore sets up archiving on cluster. Without the plugin, a cluster that already
// archives with CNPG's built-in support keeps doing so. It returns whether base backups can run.
func (r *TrussInstanceReconciler) ensureObjectStore(ctx context.Context, ti *appsv1alpha1.TrussInstance, cluster, existing *unstructured.Unstructured, plugin bool) (bool, error) {
	if !ti.Spec.Backup.Enabled {
		return false, nil
	}
	if !plugin {
		builtIn, ok, _ := unstructured.NestedMap(existing.Object, "spec", "backup")
		if !ok {
			return false, nil
		}
		return true, unstructured.SetNestedMap(cluster.Object, builtIn, "spec", "backup")
	}
	store, err := r.desiredObjectStore(ti)
	if err != nil {
		return false, err
	}
	if err := r.applySSA(ctx, store); err != nil {
		return false, err
	}
	return true, unstructured.SetNestedSlice(cluster.Object, []any{map[string]any{
		"name": barmanPlugin, "isWALArchiver": true,
		"parameters": map[string]any{"barmanObjectName": store.GetName()},
	}}, "spec", "plugins")
}

// ensureScheduledBackup applies the schedule, or removes it when backups are off.
func (r *TrussInstanceReconciler) ensureScheduledBackup(ctx context.Context, ti *appsv1alpha1.TrussInstance, wanted, plugin bool) error {
	sb, err := r.desiredScheduledBackup(ti, plugin)
	if err != nil {
		return err
	}
	if wanted {
		return r.applySSA(ctx, sb)
	}
	live := newUnstructured(cnpgScheduledBackupGVK, ti.Namespace, sb.GetName())
	if err := r.Get(ctx, client.ObjectKeyFromObject(live), live); err != nil {
		return client.IgnoreNotFound(err)
	}
	if !metav1.IsControlledBy(live, ti) {
		return nil
	}
	return client.IgnoreNotFound(r.Delete(ctx, live))
}

// observeBackups fills ti.Status.Database.Recovery and reports whether changes reach the archive.
func (r *TrussInstanceReconciler) observeBackups(ctx context.Context, ti *appsv1alpha1.TrussInstance, cluster *unstructured.Unstructured, plugin bool) error {
	db := ti.Status.Database
	if !ti.Spec.Backup.Enabled {
		db.Recovery = nil
		meta.RemoveStatusCondition(&ti.Status.Conditions, condDatabaseArchived)
		forgetBackupMetrics(ti)
		return nil
	}
	if db.Recovery == nil {
		db.Recovery = &appsv1alpha1.RecoveryWindow{}
	}
	window := db.Recovery
	if plugin {
		store := newUnstructured(barmanObjectStoreGVK, ti.Namespace, cnpgClusterName(ti))
		if err := r.Get(ctx, client.ObjectKeyFromObject(store), store); client.IgnoreNotFound(err) != nil {
			return err
		}
		window.Earliest, window.LastBackup = storeWindow(store, cnpgClusterName(ti))
	} else {
		window.Earliest = timeAt(cluster.Object, "status", "firstRecoverabilityPoint")
		window.LastBackup = timeAt(cluster.Object, "status", "lastSuccessfulBackup")
	}
	// Keep the last known time while the primary cannot be asked.
	primary, _, _ := unstructured.NestedString(cluster.Object, "status", "currentPrimary")
	if ip, _, _ := unstructured.NestedString(cluster.Object, "status", "instancesReportedState", primary, "ip"); ip != "" {
		if t := lastArchived(ctx, "http://"+net.JoinHostPort(ip, cnpgMetricsPort)+"/metrics"); t != nil {
			window.LastArchived = t
		}
	}

	status, reason, msg := archivingState(cluster, plugin)
	if setCondition(ti, condDatabaseArchived, status, reason, msg) && status == metav1.ConditionFalse {
		r.event(ti, corev1.EventTypeWarning, "DatabaseArchivingStopped", msg)
	}
	recordBackupMetrics(ti, status)
	return nil
}

// archivingState turns CNPG's own archiving condition into ours.
func archivingState(cluster *unstructured.Unstructured, plugin bool) (metav1.ConditionStatus, string, string) {
	_, builtIn, _ := unstructured.NestedMap(cluster.Object, "spec", "backup", "barmanObjectStore")
	if !plugin && !builtIn {
		return metav1.ConditionFalse, "BarmanPluginNotInstalled", "backups are not running: " + barmanPluginMissing
	}
	conditions, _, _ := unstructured.NestedSlice(cluster.Object, "status", "conditions")
	for _, c := range conditions {
		c, _ := c.(map[string]any)
		if c["type"] != "ContinuousArchiving" {
			continue
		}
		if c["status"] != "True" {
			return metav1.ConditionFalse, "ArchivingFailing", fmt.Sprintf("Postgres cannot store its changes in the archive: %v", c["message"])
		}
		if !plugin {
			return metav1.ConditionTrue, "BuiltInArchiving", "archiving works, but " + barmanPluginMissing + ". Install it before CloudNativePG 1.32, which no longer archives without it"
		}
		return metav1.ConditionTrue, "Archiving", "changes are being stored in the archive"
	}
	return metav1.ConditionUnknown, "WaitingForFirstFile", "nothing has been archived yet"
}

func timeAt(obj map[string]any, path ...string) *metav1.Time {
	s, _, _ := unstructured.NestedString(obj, path...)
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return nil
	}
	return &metav1.Time{Time: t}
}

// storeWindow reads the oldest restorable moment and the last base backup of server.
func storeWindow(store *unstructured.Unstructured, server string) (earliest, lastBackup *metav1.Time) {
	path := []string{"status", "serverRecoveryWindow", server}
	return timeAt(store.Object, append(path, "firstRecoverabilityPoint")...), timeAt(store.Object, append(path, "lastSuccessfulBackupTime")...)
}

var instanceMetrics = &http.Client{Timeout: 3 * time.Second}

// lastArchived reads when Postgres last archived a file from the metrics every CNPG instance serves.
func lastArchived(ctx context.Context, url string) *metav1.Time {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil
	}
	res, err := instanceMetrics.Do(req)
	if err != nil {
		return nil
	}
	defer func() { _ = res.Body.Close() }()
	for lines := bufio.NewScanner(res.Body); lines.Scan(); {
		if value, ok := strings.CutPrefix(lines.Text(), "cnpg_pg_stat_archiver_last_archived_time "); ok {
			if at, err := strconv.ParseFloat(value, 64); err == nil && at > 0 {
				return &metav1.Time{Time: time.Unix(int64(at), 0)}
			}
			return nil
		}
	}
	return nil
}

// addRecovery makes a new cluster start from the backups of another instance.
func addRecovery(ti *appsv1alpha1.TrussInstance, cluster *unstructured.Unstructured) error {
	recovery := map[string]any{"source": "source", "database": "truss", "owner": "truss"}
	if t := ti.Spec.Restore.TargetTime; t != "" {
		recovery["recoveryTarget"] = map[string]any{"targetTime": t}
	}
	if err := unstructured.SetNestedMap(cluster.Object, map[string]any{"recovery": recovery}, "spec", "bootstrap"); err != nil {
		return err
	}
	// The archive has one folder per cluster name, so the new cluster never writes to the old folder.
	return unstructured.SetNestedSlice(cluster.Object, []any{map[string]any{
		"name": "source",
		"plugin": map[string]any{"name": barmanPlugin, "parameters": map[string]any{
			"barmanObjectName": cnpgClusterName(ti), "serverName": ti.Spec.Restore.From + "-pg",
		}},
	}}, "spec", "externalClusters")
}

// checkRestore looks for problems before a restore starts. A nil result means go ahead. The
// source may be gone, so what cannot be looked up is left for the recovery itself to find.
func (r *TrussInstanceReconciler) checkRestore(ctx context.Context, ti *appsv1alpha1.TrussInstance, source *unstructured.Unstructured, plugin bool) (*depResult, error) {
	no := func(reason, format string, args ...any) (*depResult, error) {
		return &depResult{reason: reason, msg: fmt.Sprintf(format, args...)}, nil
	}
	from, target := ti.Spec.Restore.From, time.Time{}
	if !ti.Spec.Backup.Enabled {
		return no("RestoreInvalid", "restore requires backup.enabled, with the destinationPath the backups were written to")
	}
	if !plugin {
		return no("BarmanPluginNotInstalled", "cannot restore: %s", barmanPluginMissing)
	}
	if from == ti.Name {
		return no("RestoreInvalid", "restore into an instance with another name: a new database must not write into the archive of the old one")
	}
	if s := ti.Spec.Restore.TargetTime; s != "" {
		var err error
		if target, err = time.Parse(time.RFC3339, s); err != nil {
			return no("RestoreInvalid", "restore.targetTime %q is not a time like 2026-12-27T10:15:00Z", s)
		}
		if target.After(time.Now()) {
			return no("RestoreTargetInFuture", "restore.targetTime %s is in the future", s)
		}
	}

	size := func(c *unstructured.Unstructured) resource.Quantity {
		s, _, _ := unstructured.NestedString(c.Object, "spec", "storage", "size")
		q, _ := resource.ParseQuantity(s)
		return q
	}
	_, storage := managedPGShape(ti)
	if have, need := resource.MustParse(storage), size(source); need.Cmp(have) > 0 {
		return no("RestoreInvalid", "%s has %s of storage and this instance %s: choose the same scaling.profile", from, need.String(), have.String())
	}

	store := newUnstructured(barmanObjectStoreGVK, ti.Namespace, from+"-pg")
	if err := r.Get(ctx, client.ObjectKeyFromObject(store), store); err == nil {
		if path, _, _ := unstructured.NestedString(store.Object, "spec", "configuration", "destinationPath"); path != ti.Spec.Backup.DestinationPath {
			return no("RestoreInvalid", "%s writes its backups to %s, not to backup.destinationPath %s", from, path, ti.Spec.Backup.DestinationPath)
		}
		if earliest, _ := storeWindow(store, from+"-pg"); earliest != nil && !target.IsZero() && target.Before(earliest.Time) {
			return no("RestoreTargetTooEarly", "%s can be restored to %s at the earliest", from, earliest.UTC().Format(time.RFC3339))
		}
	} else if !apierrors.IsNotFound(err) {
		return nil, err
	}
	src := &appsv1alpha1.TrussInstance{}
	if err := r.Get(ctx, client.ObjectKey{Namespace: ti.Namespace, Name: from}, src); err == nil {
		if db := src.Status.Database; db != nil && db.Recovery != nil && db.Recovery.LastArchived != nil && target.After(db.Recovery.LastArchived.Time) {
			return no("RestoreTargetNotArchived", "the archive of %s ends at %s, before restore.targetTime. Waiting for the next file, which takes up to 5 minutes on a busy database", from, db.Recovery.LastArchived.UTC().Format(time.RFC3339))
		}
	} else if !apierrors.IsNotFound(err) {
		return nil, err
	}

	// Saved credentials in the restored database can only be read with the key that wrote them.
	key := &corev1.Secret{}
	if err := r.Get(ctx, client.ObjectKey{Namespace: ti.Namespace, Name: appSecretName(ti)}, key); err == nil {
		return nil, nil
	} else if !apierrors.IsNotFound(err) {
		return nil, err
	}
	if err := r.Get(ctx, client.ObjectKey{Namespace: ti.Namespace, Name: from + "-app"}, key); apierrors.IsNotFound(err) {
		return no("EncryptionKeyMissing", "Secret %s-app is gone. Create Secret %s with its ENCRYPTION_KEY first, or saved credentials cannot be read", from, appSecretName(ti))
	} else if err != nil {
		return nil, err
	}
	copied := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: appSecretName(ti), Namespace: ti.Namespace, Labels: componentLabels(ti, "deps")},
		Type:       corev1.SecretTypeOpaque,
		Data:       key.Data,
	}
	if err := controllerutil.SetControllerReference(ti, copied, r.Scheme); err != nil {
		return nil, err
	}
	return nil, r.Create(ctx, copied)
}

// restoreFailure describes a recovery that failed, or returns "".
func restoreFailure(cluster *unstructured.Unstructured) string {
	if phase, _, _ := unstructured.NestedString(cluster.Object, "status", "phase"); phase != "Cluster is unrecoverable and needs manual intervention" {
		return ""
	}
	why, _, _ := unstructured.NestedString(cluster.Object, "status", "phaseReason")
	return "the restore failed. Usually the archive cannot be reached, has no base backup from before the target, ends before the target, or already has a folder from an older instance with this name. " + why
}
