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
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

func backupTI(name string) *appsv1alpha1.TrussInstance {
	ti := newTI(name, appsv1alpha1.DepSpec{Mode: "managed"}, "small")
	ti.UID = "1"
	ti.Spec.Backup = appsv1alpha1.BackupSpec{Enabled: true, DestinationPath: "s3://b/truss", EndpointURL: "http://s3:9000", ExistingSecret: "backup-creds", RetentionPolicy: "30d"}
	return ti
}

// backupCluster is an API server with CloudNativePG, with or without the Barman Cloud plugin.
func backupCluster(t *testing.T, plugin bool, objs ...client.Object) *TrussInstanceReconciler {
	t.Helper()
	sch := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{appsv1alpha1.AddToScheme, clientgoscheme.AddToScheme} {
		if err := add(sch); err != nil {
			t.Fatal(err)
		}
	}
	mapper := meta.NewDefaultRESTMapper(nil)
	for gvk := range sch.AllKnownTypes() {
		mapper.Add(gvk, meta.RESTScopeNamespace)
	}
	mapper.Add(cnpgClusterGVK, meta.RESTScopeNamespace)
	mapper.Add(cnpgScheduledBackupGVK, meta.RESTScopeNamespace)
	if plugin {
		mapper.Add(barmanObjectStoreGVK, meta.RESTScopeNamespace)
	}
	return &TrussInstanceReconciler{Scheme: sch, Client: fake.NewClientBuilder().WithScheme(sch).WithRESTMapper(mapper).WithObjects(objs...).Build()}
}

func fetch(t *testing.T, r *TrussInstanceReconciler, like *unstructured.Unstructured) map[string]any {
	t.Helper()
	if err := r.Get(context.Background(), client.ObjectKeyFromObject(like), like); err != nil {
		t.Fatalf("%s %s: %v", like.GetKind(), like.GetName(), err)
	}
	return like.Object
}

func provision(t *testing.T, r *TrussInstanceReconciler, ti *appsv1alpha1.TrussInstance) depResult {
	t.Helper()
	res, err := r.ensureManagedPostgres(context.Background(), ti)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func at(obj map[string]any, path string) any {
	v, _, _ := unstructured.NestedFieldNoCopy(obj, strings.Split(path, ".")...)
	return v
}

// builtInCluster is a cluster created before Truss used the plugin.
func builtInCluster(name string) *unstructured.Unstructured {
	u := newUnstructured(cnpgClusterGVK, "default", name)
	u.Object["spec"] = map[string]any{
		"instances": int64(1), "storage": map[string]any{"size": "2Gi"},
		"bootstrap": map[string]any{"initdb": map[string]any{"database": "truss"}},
		"backup":    map[string]any{"barmanObjectStore": map[string]any{"destinationPath": "s3://b/truss"}},
	}
	u.Object["status"] = map[string]any{
		"image": "pg:17", "firstRecoverabilityPoint": "2026-12-01T02:00:00Z",
		"conditions": []any{map[string]any{"type": "ContinuousArchiving", "status": "True"}},
	}
	return u
}

func TestBackupsUseThePlugin(t *testing.T) {
	r, ti := backupCluster(t, true), backupTI("demo")
	provision(t, r, ti)

	store := fetch(t, r, newUnstructured(barmanObjectStoreGVK, "default", "demo-pg"))
	for path, want := range map[string]any{
		"spec.configuration.destinationPath":                "s3://b/truss",
		"spec.configuration.endpointURL":                    "http://s3:9000",
		"spec.configuration.s3Credentials.accessKeyId.name": "backup-creds",
		"spec.retentionPolicy":                              "30d",
	} {
		if got := at(store, path); got != want {
			t.Errorf("ObjectStore %s = %v, want %v", path, got, want)
		}
	}
	cluster := fetch(t, r, newUnstructured(cnpgClusterGVK, "default", "demo-pg"))
	plugins, _ := at(cluster, "spec.plugins").([]any)
	if len(plugins) != 1 || at(plugins[0].(map[string]any), "parameters.barmanObjectName") != "demo-pg" {
		t.Errorf("plugins = %v", plugins)
	}
	if at(cluster, "spec.backup") != nil {
		t.Error("the built-in backup config is gone from CloudNativePG 1.32 and must not be set")
	}
	sb := fetch(t, r, newUnstructured(cnpgScheduledBackupGVK, "default", "demo-pg-backup"))
	if at(sb, "spec.method") != "plugin" || at(sb, "spec.immediate") != true || at(sb, "spec.schedule") != "0 0 2 * * *" {
		t.Errorf("ScheduledBackup spec = %v", sb["spec"])
	}

	if v, _ := envValue(apiEnv(ti), "TRUSS_INSTANCE"); v.Value != "default/demo" {
		t.Errorf("TRUSS_INSTANCE = %q", v.Value)
	}

	// Switched off: no more base backups, and nothing about backups in the status.
	ti.Spec.Backup.Enabled = false
	provision(t, r, ti)
	gone := newUnstructured(cnpgScheduledBackupGVK, "default", "demo-pg-backup")
	if err := r.Get(context.Background(), client.ObjectKeyFromObject(gone), gone); err == nil {
		t.Error("the schedule should be removed when backups are off")
	}
	if ti.Status.Database.Recovery != nil || meta.FindStatusCondition(ti.Status.Conditions, condDatabaseArchived) != nil {
		t.Error("no backup status expected when backups are off")
	}
}

func TestBackupsWithoutThePlugin(t *testing.T) {
	// A new database runs, and says that it has no backups.
	r, ti := backupCluster(t, false), backupTI("demo")
	provision(t, r, ti)
	fetch(t, r, newUnstructured(cnpgClusterGVK, "default", "demo-pg"))
	if c := meta.FindStatusCondition(ti.Status.Conditions, condDatabaseArchived); c == nil || c.Status != metav1.ConditionFalse || c.Reason != "BarmanPluginNotInstalled" {
		t.Errorf("condition = %+v", c)
	}

	// An existing one keeps archiving the old way until the plugin is there.
	r, ti = backupCluster(t, false, builtInCluster("demo-pg")), backupTI("demo")
	provision(t, r, ti)
	if at(fetch(t, r, newUnstructured(cnpgClusterGVK, "default", "demo-pg")), "spec.backup.barmanObjectStore.destinationPath") != "s3://b/truss" {
		t.Error("the built-in backup must keep running without the plugin")
	}
	if at(fetch(t, r, newUnstructured(cnpgScheduledBackupGVK, "default", "demo-pg-backup")), "spec.method") != nil {
		t.Error("base backups must stay on the built-in method without the plugin")
	}
	if c := meta.FindStatusCondition(ti.Status.Conditions, condDatabaseArchived); c == nil || c.Reason != "BuiltInArchiving" || !strings.Contains(c.Message, "1.32") {
		t.Errorf("condition = %+v", c)
	}
	if e := ti.Status.Database.Recovery.Earliest; e == nil || e.Year() != 2026 {
		t.Errorf("earliest = %v", e)
	}
}

func TestRestore(t *testing.T) {
	key := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "old-app", Namespace: "default"}, Data: map[string][]byte{"ENCRYPTION_KEY": []byte("k")}}
	store := newUnstructured(barmanObjectStoreGVK, "default", "old-pg")
	store.Object["spec"] = map[string]any{"configuration": map[string]any{"destinationPath": "s3://b/truss"}}
	store.Object["status"] = map[string]any{"serverRecoveryWindow": map[string]any{"old-pg": map[string]any{"firstRecoverabilityPoint": "2026-12-01T02:00:00Z"}}}
	old := backupTI("old")
	old.Status.Database = &appsv1alpha1.DatabaseStatus{Recovery: &appsv1alpha1.RecoveryWindow{LastArchived: &metav1.Time{Time: time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)}}}
	source := builtInCluster("old-pg")

	restore := func(target string) *appsv1alpha1.TrussInstance {
		ti := backupTI("new")
		ti.Spec.Restore = &appsv1alpha1.RestoreSpec{From: "old", TargetTime: target}
		return ti
	}
	for _, c := range []struct {
		name, want string
		plugin     bool
		ti         *appsv1alpha1.TrussInstance
		objs       []client.Object
	}{
		{"no plugin", "BarmanPluginNotInstalled", false, restore(""), nil},
		{"same name", "RestoreInvalid", true, func() *appsv1alpha1.TrussInstance { ti := restore(""); ti.Name = "old"; return ti }(), nil},
		{"future", "RestoreTargetInFuture", true, restore("2999-01-01T00:00:00Z"), nil},
		{"before the first backup", "RestoreTargetTooEarly", true, restore("2026-11-30T00:00:00Z"), []client.Object{key, store, old}},
		{"after the archive ends", "RestoreTargetNotArchived", true, restore("2026-12-11T00:00:00Z"), []client.Object{key, store, old}},
		{"other bucket", "RestoreInvalid", true, func() *appsv1alpha1.TrussInstance {
			ti := restore("")
			ti.Spec.Backup.DestinationPath = "s3://other"
			return ti
		}(), []client.Object{key, store}},
		{"no encryption key", "EncryptionKeyMissing", true, restore(""), nil},
	} {
		r := backupCluster(t, c.plugin, c.objs...)
		if res := provision(t, r, c.ti); res.reason != c.want {
			t.Errorf("%s: reason = %q (%s), want %q", c.name, res.reason, res.msg, c.want)
		}
		if err := r.Get(context.Background(), client.ObjectKey{Namespace: "default", Name: c.ti.Name + "-pg"}, newUnstructured(cnpgClusterGVK, "", "")); err == nil {
			t.Errorf("%s: no cluster may be created", c.name)
		}
	}

	r, ti := backupCluster(t, true, key, store, old, source), restore("2026-12-05T10:00:00.5Z")
	provision(t, r, ti)
	cluster := fetch(t, r, newUnstructured(cnpgClusterGVK, "default", "new-pg"))
	for path, want := range map[string]any{
		"spec.bootstrap.recovery.recoveryTarget.targetTime": "2026-12-05T10:00:00.5Z",
		"spec.bootstrap.recovery.owner":                     "truss",
		"spec.bootstrap.initdb":                             nil,
		"spec.imageName":                                    "pg:17",
	} {
		if got := at(cluster, path); got != want {
			t.Errorf("%s = %v, want %v", path, got, want)
		}
	}
	external := at(cluster, "spec.externalClusters").([]any)[0].(map[string]any)
	if at(external, "plugin.parameters.serverName") != "old-pg" || at(external, "plugin.parameters.barmanObjectName") != "new-pg" {
		t.Errorf("source = %v", external)
	}
	copied := &corev1.Secret{}
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: "default", Name: "new-app"}, copied); err != nil || string(copied.Data["ENCRYPTION_KEY"]) != "k" {
		t.Errorf("the encryption key must be copied: %v", err)
	}

	// A recovery that cannot work is reported as such.
	stuck := newUnstructured(cnpgClusterGVK, "default", "new-pg")
	fetch(t, r, stuck)
	stuck.Object["status"] = map[string]any{"phase": "Cluster is unrecoverable and needs manual intervention", "phaseReason": "see new-pg-1"}
	if err := r.Update(context.Background(), stuck); err != nil {
		t.Fatal(err)
	}
	if res := provision(t, r, ti); res.reason != "RestoreFailing" || !strings.Contains(res.msg, "new-pg-1") {
		t.Errorf("reason = %q (%s), want RestoreFailing", res.reason, res.msg)
	}

	// The same name again, while the old database is still being removed.
	again := restore("2026-12-06T10:00:00Z")
	again.UID = "2"
	if res := provision(t, r, again); !strings.Contains(res.msg, "previous database") {
		t.Errorf("must wait for the old database, got %q", res.msg)
	}

	// Later runs keep the way the database started, even with restore taken out of the spec.
	ti.Spec.Restore = nil
	provision(t, r, ti)
	cluster = fetch(t, r, newUnstructured(cnpgClusterGVK, "default", "new-pg"))
	if at(cluster, "spec.bootstrap.recovery") == nil || at(cluster, "spec.bootstrap.initdb") != nil || at(cluster, "spec.externalClusters") == nil {
		t.Errorf("bootstrap changed: %v", cluster["spec"])
	}
}

func TestRestoredInstanceHoldsItsQueues(t *testing.T) {
	ti := backupTI("new")
	if got, _ := envValue(apiEnv(ti), "TRUSS_RESTORED_FROM"); got.Value != "" {
		t.Error("an instance that was not restored must not hold its queues")
	}
	ti.Spec.Restore = &appsv1alpha1.RestoreSpec{From: "old", TargetTime: "2026-12-05T10:00:00Z"}
	if got, _ := envValue(apiEnv(ti), "TRUSS_RESTORED_FROM"); got.Value != "old@2026-12-05T10:00:00Z" {
		t.Errorf("TRUSS_RESTORED_FROM = %q", got.Value)
	}
}

func TestArchivingState(t *testing.T) {
	c := builtInCluster("x-pg")
	c.Object["status"] = map[string]any{"conditions": []any{map[string]any{"type": "ContinuousArchiving", "status": "False", "message": "exit status 2"}}}
	if status, reason, msg := archivingState(c, true); status != metav1.ConditionFalse || reason != "ArchivingFailing" || !strings.Contains(msg, "exit status 2") {
		t.Errorf("got %s %s %q", status, reason, msg)
	}
	c.Object["status"] = map[string]any{}
	if status, _, _ := archivingState(c, true); status != metav1.ConditionUnknown {
		t.Errorf("a cluster that has archived nothing yet = %s, want Unknown", status)
	}
}

func TestLastArchived(t *testing.T) {
	body := "# HELP cnpg_pg_stat_archiver_last_archived_time x\ncnpg_pg_stat_archiver_last_archived_time 1.7650000005e+09\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) }))
	defer srv.Close()
	if got := lastArchived(context.Background(), srv.URL); got == nil || got.Unix() != 1765000000 {
		t.Errorf("got %v", got)
	}
	body = "cnpg_pg_stat_archiver_last_archived_time -1\n"
	if got := lastArchived(context.Background(), srv.URL); got != nil {
		t.Errorf("nothing archived yet, got %v", got)
	}
}
