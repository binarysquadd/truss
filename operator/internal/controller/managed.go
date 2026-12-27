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

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

// cnpgClusterGVK is the CloudNativePG Cluster kind the operator provisions for a
// managed Postgres dependency. We address it as unstructured so the operator
// takes no compile-time dependency on the CNPG Go module: the CRD being present
// in the cluster is the only coupling.
var cnpgClusterGVK = schema.GroupVersionKind{Group: "postgresql.cnpg.io", Version: "v1", Kind: "Cluster"}

// managedPGImage is what new clusters run. It includes pgvector. Its major version must not
// be newer than pg_dump in the API image (apps/api/Dockerfile), or backups fail.
const managedPGImage = "ghcr.io/cloudnative-pg/postgresql:18-standard-trixie"

// cnpgClusterName is the CNPG Cluster the operator owns for ti.
func cnpgClusterName(ti *appsv1alpha1.TrussInstance) string { return ti.Name + "-pg" }

// cnpgAppSecretName is the Secret CNPG publishes for the application role. It
// carries a ready-to-use connection string under key "uri", which is what the
// API consumes (see pgSecretRef).
func cnpgAppSecretName(ti *appsv1alpha1.TrussInstance) string {
	return cnpgClusterName(ti) + "-app"
}

// managedPGShape maps the app-tier Scaling profile onto the managed database:
// dev gets a single instance, medium/large get a 3-node HA cluster. Sizing the
// data tier with the app tier keeps one knob honest instead of two.
func managedPGShape(ti *appsv1alpha1.TrussInstance) (instances int64, storage string) {
	switch ti.Spec.Scaling.Profile {
	case "large":
		return 3, "50Gi"
	case "medium":
		return 3, "10Gi"
	default: // small or unset
		return 1, "2Gi"
	}
}

// desiredManagedPostgres builds the CNPG Cluster the operator owns. CNPG then
// runs the HA topology, handles failover, and publishes the -app connection
// secret the API reads. The owner reference makes teardown pure garbage
// collection: deleting the TrussInstance deletes the Cluster.
func (r *TrussInstanceReconciler) desiredManagedPostgres(ti *appsv1alpha1.TrussInstance) (*unstructured.Unstructured, error) {
	instances, storage := managedPGShape(ti)
	spec := map[string]any{
		"instances": instances,
		"storage":   map[string]any{"size": storage},
		"bootstrap": map[string]any{
			"initdb": map[string]any{
				"database": "truss",
				"owner":    "truss",
				// Let the app role create the per-tenant RLS roles (anon/authenticated).
				// postInitSQL runs once, as superuser, right after initdb.
				// CREATEDB is for the database per organization, branches and restores.
				"postInitSQL": []any{`ALTER ROLE "truss" CREATEROLE CREATEDB`},
				// Only a superuser can add pgvector, so put it where new databases copy from.
				"postInitTemplateSQL":    []any{`CREATE EXTENSION IF NOT EXISTS vector`},
				"postInitApplicationSQL": []any{`CREATE EXTENSION IF NOT EXISTS vector`},
			},
		},
	}
	if instances > 1 && ti.Spec.Resilience.DatabaseDurability != "fast" {
		spec["postgresql"] = map[string]any{"synchronous": map[string]any{
			"method": "any", "number": int64(1), "dataDurability": "required", "failoverQuorum": true,
		}}
	}
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": cnpgClusterGVK.GroupVersion().String(),
		"kind":       cnpgClusterGVK.Kind,
		"metadata": map[string]any{
			"name":      cnpgClusterName(ti),
			"namespace": ti.Namespace,
		},
		"spec": spec,
	}}
	if err := controllerutil.SetControllerReference(ti, u, r.Scheme); err != nil {
		return nil, err
	}
	return u, nil
}

// ensureManagedPostgres provisions and gates on the operator-managed Postgres.
// It applies the CNPG Cluster, then reports not-ready (with a human reason)
// while CNPG is absent or the cluster has not reached a healthy state, and ready
// only once every desired instance is ready and the -app secret exists. This is
// the managed half of the dependency-ordering seam: the app tier never rolls
// until its database is actually serving.
func (r *TrussInstanceReconciler) ensureManagedPostgres(ctx context.Context, ti *appsv1alpha1.TrussInstance) (depResult, error) {
	// The managed path needs the CloudNativePG operator in the cluster. Mirror the
	// observability guard: a cluster without CNPG gets a clear reason, not a crash.
	if !r.crdPresent(cnpgClusterGVK) {
		return depResult{reason: "CloudNativePGNotInstalled", msg: "managed postgres requires the CloudNativePG operator (CRD postgresql.cnpg.io) in the cluster"}, nil
	}

	if b := ti.Spec.Backup; b.Enabled && (b.DestinationPath == "" || b.ExistingSecret == "") {
		return depResult{reason: "BackupMisconfigured", msg: "backup.enabled requires backup.destinationPath and backup.existingSecret"}, nil
	}

	obj, err := r.desiredManagedPostgres(ti)
	if err != nil {
		return depResult{}, err
	}
	// Pin the version of a new cluster. An existing one keeps its image and first-start setup.
	image := managedPGImage
	plugin := r.crdPresent(barmanObjectStoreGVK)
	existing := newUnstructured(cnpgClusterGVK, obj.GetNamespace(), obj.GetName())
	if err := r.Get(ctx, client.ObjectKeyFromObject(obj), existing); err == nil {
		// An instance that was deleted and made again must not take over what is left of the old database.
		if owner := metav1.GetControllerOf(existing); owner != nil && owner.UID != ti.UID {
			return depResult{reason: "PostgresProvisioning", msg: "waiting for the previous database " + obj.GetName() + " to be removed"}, nil
		}
		image, _, _ = unstructured.NestedString(existing.Object, "spec", "imageName")
		for _, field := range []string{"bootstrap", "externalClusters"} {
			if v, ok, _ := unstructured.NestedFieldCopy(existing.Object, "spec", field); ok {
				if err := unstructured.SetNestedField(obj.Object, v, "spec", field); err != nil {
					return depResult{}, err
				}
			}
		}
	} else if !apierrors.IsNotFound(err) {
		return depResult{}, err
	} else if ti.Spec.Restore != nil {
		source := newUnstructured(cnpgClusterGVK, ti.Namespace, ti.Spec.Restore.From+"-pg")
		if err := r.Get(ctx, client.ObjectKeyFromObject(source), source); client.IgnoreNotFound(err) != nil {
			return depResult{}, err
		}
		if problem, err := r.checkRestore(ctx, ti, source, plugin); err != nil || problem != nil {
			if problem == nil {
				problem = &depResult{}
			}
			return *problem, err
		}
		// Files on disk only open with the Postgres version that wrote them.
		if running, _, _ := unstructured.NestedString(source.Object, "status", "image"); running != "" {
			image = running
		}
		if err := addRecovery(ti, obj); err != nil {
			return depResult{}, err
		}
	}
	if image != "" {
		if err := unstructured.SetNestedField(obj.Object, image, "spec", "imageName"); err != nil {
			return depResult{}, err
		}
	}
	canBackUp, err := r.ensureObjectStore(ctx, ti, obj, existing, plugin)
	if err != nil {
		return depResult{}, err
	}
	if err := r.applySSA(ctx, obj); err != nil {
		return depResult{}, err
	}
	// Readiness of the app does not depend on backups. See the DatabaseArchived condition.
	if err := r.ensureScheduledBackup(ctx, ti, canBackUp, plugin); err != nil {
		return depResult{}, err
	}

	// The first time, wait for every instance. After that one is enough: losing a replica
	// must not stop the operator from repairing and upgrading everything else.
	live := newUnstructured(cnpgClusterGVK, obj.GetNamespace(), obj.GetName())
	if err := r.Get(ctx, client.ObjectKeyFromObject(obj), live); err != nil {
		if apierrors.IsNotFound(err) {
			return depResult{reason: "PostgresProvisioning", msg: "waiting for CloudNativePG to create the cluster"}, nil
		}
		return depResult{}, err
	}
	firstTime := !observeDatabase(ti, live, r.event)
	db := ti.Status.Database
	if err := r.observeBackups(ctx, ti, live, plugin); err != nil {
		return depResult{}, err
	}
	if db.Desired == 0 || db.Ready == 0 || (firstTime && db.Ready < db.Desired) {
		if primary, _, _ := unstructured.NestedString(live.Object, "status", "currentPrimary"); ti.Spec.Restore != nil && primary == "" {
			if failure := restoreFailure(live); failure != "" {
				return depResult{reason: "RestoreFailing", msg: failure}, nil
			}
		}
		phase, _, _ := unstructured.NestedString(live.Object, "status", "phase")
		return depResult{reason: "PostgresProvisioning", msg: "managed postgres not healthy yet: " + phase}, nil
	}

	// The -app secret must exist before the API can mount it.
	if err := r.Get(ctx, client.ObjectKey{Namespace: ti.Namespace, Name: cnpgAppSecretName(ti)}, &corev1.Secret{}); err != nil {
		if apierrors.IsNotFound(err) {
			return depResult{reason: "PostgresProvisioning", msg: "waiting for CNPG to publish the app connection secret"}, nil
		}
		return depResult{}, err
	}

	return depResult{ready: true, reason: "ManagedPostgresReady", msg: "operator-managed postgres is healthy"}, nil
}

// pgSecretRef returns the Secret name + key the API reads its Postgres connection
// string from: the BYO secret's "database-url", or the CNPG-managed -app secret's
// "uri". ok is false when no Postgres is configured.
func pgSecretRef(ti *appsv1alpha1.TrussInstance) (name, key string, ok bool) {
	pg := ti.Spec.Dependencies.Postgres
	switch pg.Mode {
	case "managed":
		return cnpgAppSecretName(ti), "uri", true
	case "byo":
		if pg.ExistingSecret != "" {
			return pg.ExistingSecret, "database-url", true
		}
	}
	return "", "", false
}
