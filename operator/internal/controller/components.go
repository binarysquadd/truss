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
	"encoding/json"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

const (
	apiImageRepo       = "ghcr.io/binarysquadd/truss-api"
	dashboardImageRepo = "ghcr.io/binarysquadd/truss-dashboard"
	apiPort            = int32(8787)
	dashboardPort      = int32(8080)
)

// componentLabels are applied to and selected by a component's workload.
func componentLabels(ti *appsv1alpha1.TrussInstance, comp string) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":       "truss-" + comp,
		"app.kubernetes.io/instance":   ti.Name,
		"app.kubernetes.io/component":  comp,
		"app.kubernetes.io/managed-by": "truss-operator",
	}
}

// profileResources maps a scaling profile to container resource requirements.
func profileResources(profile string) corev1.ResourceRequirements {
	list := func(cpu, mem string) corev1.ResourceList {
		return corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse(cpu),
			corev1.ResourceMemory: resource.MustParse(mem),
		}
	}
	switch profile {
	case "large":
		return corev1.ResourceRequirements{Requests: list("500m", "512Mi"), Limits: list("2", "2Gi")}
	case "medium":
		return corev1.ResourceRequirements{Requests: list("250m", "256Mi"), Limits: list("1", "1Gi")}
	default: // small (dev)
		return corev1.ResourceRequirements{Requests: list("100m", "128Mi"), Limits: list("500m", "512Mi")}
	}
}

// resourcesFor returns the component's explicit override, else the profile default.
func resourcesFor(comp appsv1alpha1.ComponentSpec, profile string) corev1.ResourceRequirements {
	if comp.Resources != nil {
		return *comp.Resources
	}
	return profileResources(profile)
}

// replicasOf defaults a component's replica count to 1 when unset.
func replicasOf(comp appsv1alpha1.ComponentSpec) int32 {
	if comp.Replicas <= 0 {
		return 1
	}
	return comp.Replicas
}

// hardenedContainerSecurity applies non-breaking container hardening. It does NOT
// force runAsNonRoot or drop capabilities, since those depend on the app image's
// user and the dashboard's privileged :80 bind; set those via the podTemplate
// escape hatch once you run rootless images.
func hardenedContainerSecurity() *corev1.SecurityContext {
	return &corev1.SecurityContext{
		AllowPrivilegeEscalation: ptr.To(false),
		Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
		SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		// NOTE: runAsNonRoot + readOnlyRootFilesystem intentionally omitted here — some
		// managed-dependency images (rustfs/valkey/flagd) may default to root; enabling
		// those needs per-image verification (tracked as a follow-up).
	}
}

// managedDepResources is a modest default request/limit set for operator-managed
// dependency workloads (rustfs/valkey/flagd) so one can't exhaust node resources.
func managedDepResources() corev1.ResourceRequirements {
	return corev1.ResourceRequirements{
		Requests: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse("50m"),
			corev1.ResourceMemory: resource.MustParse("64Mi"),
		},
		Limits: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse("1"),
			corev1.ResourceMemory: resource.MustParse("512Mi"),
		},
	}
}

// hardenedPodSecurity applies the RuntimeDefault seccomp profile at the pod level.
func hardenedPodSecurity() *corev1.PodSecurityContext {
	return &corev1.PodSecurityContext{
		SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
}

func tcpProbe(port int32) *corev1.Probe {
	return &corev1.Probe{
		ProbeHandler:        corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(port)}},
		InitialDelaySeconds: 5,
		PeriodSeconds:       10,
	}
}

func httpGetProbe(path string, port int32) *corev1.Probe {
	return &corev1.Probe{
		ProbeHandler:        corev1.ProbeHandler{HTTPGet: &corev1.HTTPGetAction{Path: path, Port: intstr.FromInt32(port)}},
		InitialDelaySeconds: 5,
		PeriodSeconds:       10,
	}
}

// apiEnv builds the environment for the api container from the spec.
func apiEnv(ti *appsv1alpha1.TrussInstance) []corev1.EnvVar {
	env := []corev1.EnvVar{
		{Name: "NODE_ENV", Value: "production"},
		{Name: "API_PORT", Value: "8787"},
	}
	if ti.Spec.PublicURL != "" {
		env = append(env, corev1.EnvVar{Name: "TRUSS_PUBLIC_URL", Value: ti.Spec.PublicURL})
	}
	// Lets the dashboard show how to restore this instance.
	if ti.Spec.Backup.Enabled && ti.Spec.Dependencies.Postgres.Mode == "managed" {
		env = append(env, corev1.EnvVar{Name: "TRUSS_INSTANCE", Value: ti.Namespace + "/" + ti.Name})
	}
	// A restored database holds messages its original may have handled, so queues wait for a decision.
	if r := ti.Spec.Restore; r != nil {
		env = append(env, corev1.EnvVar{Name: "TRUSS_RESTORED_FROM", Value: r.From + "@" + r.TargetTime})
	}
	// Activates the app's OpenTelemetry export (traces + OTLP metric/log push). Without it
	// the app still serves /metrics and stdout logs; it just pushes nothing.
	if ti.Spec.Observability.OTLPEndpoint != "" {
		env = append(env, corev1.EnvVar{Name: "OTEL_EXPORTER_OTLP_ENDPOINT", Value: ti.Spec.Observability.OTLPEndpoint})
	}
	// Self-hosted mode + the operator-generated app secret. ENCRYPTION_KEY is REQUIRED
	// for the API to boot, so the operator mints it (see ensureAppSecret) rather than
	// making the user pre-create it.
	env = append(env,
		corev1.EnvVar{Name: "TRUSS_SELF_HOSTED", Value: "true"},
		corev1.EnvVar{Name: "ENCRYPTION_KEY", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: appSecretName(ti)}, Key: "ENCRYPTION_KEY"}}},
	)
	env = append(env, oryEnv(ti)...)
	// One DATABASE_URL wiring for both dependency modes: byo points at the user's
	// Secret/"database-url", managed at the CNPG -app Secret/"uri" (see pgSecretRef).
	if name, key, ok := pgSecretRef(ti); ok {
		env = append(env, corev1.EnvVar{
			Name: "DATABASE_URL",
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{Name: name},
					Key:                  key,
				},
			},
		})
	}
	// Operator-managed storage/cache/flags are wired here by pointing the app at the
	// managed Services + generated Secrets. BYO deps are injected via apiEnvFrom.
	env = append(env, storageEnv(ti)...)
	env = append(env, cacheEnv(ti)...)
	env = append(env, flagsEnv(ti)...)
	return env
}

// storageEnv wires the app to operator-managed RustFS (empty for BYO — see apiEnvFrom).
func storageEnv(ti *appsv1alpha1.TrussInstance) []corev1.EnvVar {
	if ti.Spec.Dependencies.Storage.Mode != "managed" {
		return nil
	}
	ref := func(key string) *corev1.EnvVarSource {
		return &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: storageSecretName(ti)}, Key: key}}
	}
	return []corev1.EnvVar{
		{Name: "STORAGE_S3_ENDPOINT", Value: "http://" + storageName(ti) + ":9000"},
		{Name: "STORAGE_ACCESS_KEY", ValueFrom: ref("STORAGE_ACCESS_KEY")},
		{Name: "STORAGE_SECRET_KEY", ValueFrom: ref("STORAGE_SECRET_KEY")},
	}
}

// cacheEnv wires the app to operator-managed Valkey (empty for BYO).
func cacheEnv(ti *appsv1alpha1.TrussInstance) []corev1.EnvVar {
	if ti.Spec.Dependencies.Cache.Mode != "managed" {
		return nil
	}
	return []corev1.EnvVar{
		{Name: "VALKEY_HOST", Value: cacheName(ti)},
		{Name: "VALKEY_PORT", Value: "6379"},
		{Name: "VALKEY_PASSWORD", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: cacheSecretName(ti)}, Key: "VALKEY_PASSWORD"}}},
	}
}

// flagsEnv wires the app to operator-managed flagd (empty for BYO).
func flagsEnv(ti *appsv1alpha1.TrussInstance) []corev1.EnvVar {
	if ti.Spec.Dependencies.Flags.Mode != "managed" {
		return nil
	}
	return []corev1.EnvVar{
		{Name: "FLAGD_HOST", Value: "http://" + flagsName(ti)},
		{Name: "FLAGD_PORT", Value: "8013"},
	}
}

// oryEnv wires the app to the BYO Ory identity stack from the spec's endpoints.
// (Ory is byo-only in v1 — no upstream operator — so these come from the CR, not
// from an operator-provisioned workload.)
func oryEnv(ti *appsv1alpha1.TrussInstance) []corev1.EnvVar {
	e := ti.Spec.Dependencies.Ory.Endpoints
	var env []corev1.EnvVar
	add := func(name, val string) {
		if val != "" {
			env = append(env, corev1.EnvVar{Name: name, Value: val})
		}
	}
	add("KRATOS_PUBLIC_URL", e.Kratos)
	add("KETO_READ_URL", e.Keto)
	add("HYDRA_PUBLIC_URL", e.Hydra)
	add("OATHKEEPER_PROXY_URL", e.Oathkeeper)
	return env
}

// apiEnvFrom injects every BYO storage/cache/flags Secret wholesale into the app
// container (the Secret's keys are the env var names). Postgres BYO is NOT included
// here — it is wired to a single DATABASE_URL key via pgSecretRef/apiEnv.
func apiEnvFrom(ti *appsv1alpha1.TrussInstance) []corev1.EnvFromSource {
	var from []corev1.EnvFromSource
	add := func(dep appsv1alpha1.DepSpec) {
		if dep.Mode == "byo" && dep.ExistingSecret != "" {
			from = append(from, corev1.EnvFromSource{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: dep.ExistingSecret}}})
		}
	}
	add(ti.Spec.Dependencies.Storage)
	add(ti.Spec.Dependencies.Cache)
	add(ti.Spec.Dependencies.Flags)
	return from
}

// applyPodTemplateOverride strategic-merges the user's podTemplate escape-hatch
// patch over the operator-generated pod template, so an SRE can add sidecars,
// tolerations, nodeSelectors, or extra volumes without forking the operator.
// The security floor is re-asserted AFTER the merge (see enforcePodSecurityFloor).
func applyPodTemplateOverride(base corev1.PodTemplateSpec, override *runtime.RawExtension) (corev1.PodTemplateSpec, error) {
	out := base
	if override != nil && len(override.Raw) > 0 {
		baseJSON, err := json.Marshal(base)
		if err != nil {
			return base, err
		}
		merged, err := strategicpatch.StrategicMergePatch(baseJSON, override.Raw, corev1.PodTemplateSpec{})
		if err != nil {
			return base, err
		}
		// A fresh value: decoding over the old one mixes the fields of list entries that moved.
		out = corev1.PodTemplateSpec{}
		if err := json.Unmarshal(merged, &out); err != nil {
			return base, err
		}
	}
	enforcePodSecurityFloor(&out)
	return out, nil
}

// enforcePodSecurityFloor clamps the escalation-critical fields that no Truss workload
// legitimately needs, so the podTemplate escape hatch can shape scheduling / sidecars /
// volumes but can never open a privilege-escalation or node-escape path. It runs AFTER the
// strategic merge, so it always wins over the override. This matters under delegated
// multi-tenant RBAC (a tenant holding only `create trussinstances` must not be able to
// materialize a privileged / host-namespaced pod via the operator's service account); it is
// a no-op in the single-admin self-hosted default.
func enforcePodSecurityFloor(tmpl *corev1.PodTemplateSpec) {
	tmpl.Spec.HostNetwork = false
	tmpl.Spec.HostPID = false
	tmpl.Spec.HostIPC = false
	clamp := func(cs []corev1.Container) {
		for i := range cs {
			if cs[i].SecurityContext == nil {
				cs[i].SecurityContext = &corev1.SecurityContext{}
			}
			cs[i].SecurityContext.Privileged = ptr.To(false)
			cs[i].SecurityContext.AllowPrivilegeEscalation = ptr.To(false)
			// Deny capability escalation (e.g. a podTemplate adding SYS_ADMIN/NET_ADMIN).
			cs[i].SecurityContext.Capabilities = &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}}
			// Block an explicit root request. We do NOT force RunAsNonRoot=true here: that
			// needs a numeric uid to verify, and the app/nginx images declare a non-numeric
			// USER (node) — forcing it makes the kubelet refuse to start them. Running as
			// non-root is the image's responsibility (declare a numeric USER); the floor's
			// job is to stop a podTemplate from escalating.
			if cs[i].SecurityContext.RunAsUser != nil && *cs[i].SecurityContext.RunAsUser == 0 {
				cs[i].SecurityContext.RunAsUser = nil
			}
		}
	}
	clamp(tmpl.Spec.Containers)
	clamp(tmpl.Spec.InitContainers)
	// Reject hostPath volumes (node filesystem escape) from a user podTemplate.
	kept := tmpl.Spec.Volumes[:0]
	for _, v := range tmpl.Spec.Volumes {
		if v.HostPath != nil {
			continue
		}
		kept = append(kept, v)
	}
	tmpl.Spec.Volumes = kept
}

func (r *TrussInstanceReconciler) desiredAPIDeployment(ti *appsv1alpha1.TrussInstance) (*appsv1.Deployment, error) {
	labels := componentLabels(ti, "api")
	replicas := replicasOf(ti.Spec.Components.API)
	tmpl := corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{Labels: labels},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name:            "api",
				Image:           apiImageRepo + ":" + ti.Spec.Version,
				Ports:           []corev1.ContainerPort{{Name: "http", ContainerPort: apiPort}},
				Env:             apiEnv(ti),
				EnvFrom:         apiEnvFrom(ti),
				Resources:       resourcesFor(ti.Spec.Components.API, ti.Spec.Scaling.Profile),
				ReadinessProbe:  tcpProbe(apiPort),
				SecurityContext: hardenedContainerSecurity(),
			}},
			SecurityContext: hardenedPodSecurity(),
		},
	}
	if ti.Spec.Resilience.TopologySpread {
		tmpl.Spec.TopologySpreadConstraints = topologyConstraints(labels)
	}
	tmpl, err := applyPodTemplateOverride(tmpl, ti.Spec.Components.API.PodTemplate)
	if err != nil {
		return nil, err
	}
	dep := &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-api", Namespace: ti.Namespace, Labels: labels, Annotations: map[string]string{migratedVersionAnnotation: ti.Spec.Version}},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: labels},
			Template: tmpl,
		},
	}
	if err := controllerutil.SetControllerReference(ti, dep, r.Scheme); err != nil {
		return nil, err
	}
	return dep, nil
}

func (r *TrussInstanceReconciler) desiredDashboardDeployment(ti *appsv1alpha1.TrussInstance) (*appsv1.Deployment, error) {
	labels := componentLabels(ti, "dashboard")
	replicas := replicasOf(ti.Spec.Components.Dashboard)
	tmpl := corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{Labels: labels},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name:  "dashboard",
				Image: dashboardImageRepo + ":" + ti.Spec.Version,
				// The dashboard nginx proxies /api,/v1,/realtime to this upstream
				// (envsubst'd into its config). Operator services are <ti>-api, not
				// the compose default "truss-api", so inject the real host:port.
				Env:             []corev1.EnvVar{{Name: "TRUSS_API_UPSTREAM", Value: ti.Name + "-api:8787"}},
				Ports:           []corev1.ContainerPort{{Name: "http", ContainerPort: dashboardPort}},
				Resources:       resourcesFor(ti.Spec.Components.Dashboard, ti.Spec.Scaling.Profile),
				ReadinessProbe:  httpGetProbe("/", dashboardPort),
				SecurityContext: hardenedContainerSecurity(),
			}},
			SecurityContext: hardenedPodSecurity(),
		},
	}
	if ti.Spec.Resilience.TopologySpread {
		tmpl.Spec.TopologySpreadConstraints = topologyConstraints(labels)
	}
	tmpl, err := applyPodTemplateOverride(tmpl, ti.Spec.Components.Dashboard.PodTemplate)
	if err != nil {
		return nil, err
	}
	dep := &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-dashboard", Namespace: ti.Namespace, Labels: labels},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: labels},
			Template: tmpl,
		},
	}
	if err := controllerutil.SetControllerReference(ti, dep, r.Scheme); err != nil {
		return nil, err
	}
	return dep, nil
}

func (r *TrussInstanceReconciler) desiredService(ti *appsv1alpha1.TrussInstance, comp string, port int32) (*corev1.Service, error) {
	labels := componentLabels(ti, comp)
	svc := &corev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-" + comp, Namespace: ti.Namespace, Labels: labels},
		Spec: corev1.ServiceSpec{
			Selector: labels,
			Ports:    []corev1.ServicePort{{Name: "http", Port: port, TargetPort: intstr.FromInt32(port)}},
		},
	}
	if err := controllerutil.SetControllerReference(ti, svc, r.Scheme); err != nil {
		return nil, err
	}
	return svc, nil
}

// componentReadiness reads the live ready-replica count for a component's
// Deployment and reports it against the desired count.
func (r *TrussInstanceReconciler) componentReadiness(ctx context.Context, ti *appsv1alpha1.TrussInstance, comp string, desired int32) (appsv1alpha1.ComponentStatus, error) {
	dep := &appsv1.Deployment{}
	err := r.Get(ctx, client.ObjectKey{Namespace: ti.Namespace, Name: ti.Name + "-" + comp}, dep)
	if apierrors.IsNotFound(err) {
		return appsv1alpha1.ComponentStatus{Ready: 0, Desired: desired}, nil
	}
	if err != nil {
		return appsv1alpha1.ComponentStatus{}, err
	}
	return appsv1alpha1.ComponentStatus{Ready: dep.Status.ReadyReplicas, Desired: desired}, nil
}

// desiredAppTier returns every app-tier object the operator owns, in apply order.
func (r *TrussInstanceReconciler) desiredAppTier(ti *appsv1alpha1.TrussInstance) ([]client.Object, error) {
	apiDep, err := r.desiredAPIDeployment(ti)
	if err != nil {
		return nil, err
	}
	apiSvc, err := r.desiredService(ti, "api", apiPort)
	if err != nil {
		return nil, err
	}
	dashDep, err := r.desiredDashboardDeployment(ti)
	if err != nil {
		return nil, err
	}
	dashSvc, err := r.desiredService(ti, "dashboard", dashboardPort)
	if err != nil {
		return nil, err
	}
	objs := []client.Object{apiDep, apiSvc, dashDep, dashSvc}
	if ti.Spec.Components.MCP.Enabled {
		mcpObjs, err := r.desiredMCP(ti)
		if err != nil {
			return nil, err
		}
		objs = append(objs, mcpObjs...)
	}
	return objs, nil
}
