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

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

// finishMigration marks the pre-roll migration Job as succeeded. envtest runs no Job
// controller, and the app tier only rolls out once that Job is done.
func finishMigration(ctx context.Context, key types.NamespacedName) {
	ti := &appsv1alpha1.TrussInstance{}
	ExpectWithOffset(1, k8sClient.Get(ctx, key, ti)).To(Succeed())
	job := &batchv1.Job{}
	ExpectWithOffset(1, k8sClient.Get(ctx, types.NamespacedName{Name: migrationJobName(ti), Namespace: key.Namespace}, job)).To(Succeed())
	job.Status.Succeeded = 1
	ExpectWithOffset(1, k8sClient.Status().Update(ctx, job)).To(Succeed())
}

var _ = Describe("TrussInstance Controller", func() {
	Context("finalizer + reconcile lifecycle", func() {
		const (
			resourceName      = "test-resource"
			resourceNamespace = "default"
		)

		ctx := context.Background()
		key := types.NamespacedName{Name: resourceName, Namespace: resourceNamespace}
		apiKey := types.NamespacedName{Name: resourceName + "-api", Namespace: resourceNamespace}

		reconciler := func() *TrussInstanceReconciler {
			return &TrussInstanceReconciler{Client: k8sClient, Scheme: k8sClient.Scheme()}
		}
		reconcileOnce := func() {
			_, err := reconciler().Reconcile(ctx, reconcile.Request{NamespacedName: key})
			Expect(err).NotTo(HaveOccurred())
		}

		BeforeEach(func() {
			resource := &appsv1alpha1.TrussInstance{
				ObjectMeta: metav1.ObjectMeta{Name: resourceName, Namespace: resourceNamespace},
				Spec: appsv1alpha1.TrussInstanceSpec{
					Version: "0.2.0",
					Dependencies: appsv1alpha1.Dependencies{
						Postgres: appsv1alpha1.DepSpec{Mode: "byo", ExistingSecret: "truss-db"},
					},
				},
			}
			Expect(k8sClient.Create(ctx, resource)).To(Succeed())
		})

		It("gates on missing deps, applies the api workload once ready, then finalizes on delete", func() {
			ti := &appsv1alpha1.TrussInstance{}
			dep := &appsv1.Deployment{}

			By("first reconcile adds the finalizer")
			reconcileOnce()
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(controllerutil.ContainsFinalizer(ti, finalizerName)).To(BeTrue())

			By("reconcile gates while the postgres secret is missing")
			reconcileOnce()
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.Phase).To(Equal(phasePending))
			Expect(meta.IsStatusConditionFalse(ti.Status.Conditions, condDependenciesReady)).To(BeTrue())
			Expect(errors.IsNotFound(k8sClient.Get(ctx, apiKey, &appsv1.Deployment{}))).To(BeTrue())

			By("creating the postgres secret unblocks the rollout")
			Expect(k8sClient.Create(ctx, &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{Name: "truss-db", Namespace: resourceNamespace},
				Data:       map[string][]byte{"database-url": []byte("postgres://user:pass@host:5432/truss")},
			})).To(Succeed())
			reconcileOnce()
			Expect(errors.IsNotFound(k8sClient.Get(ctx, apiKey, &appsv1.Deployment{}))).To(BeTrue(), "the api must wait for migrations")

			By("the app tier rolls out once migrations finish")
			finishMigration(ctx, key)
			reconcileOnce()
			dashKey := types.NamespacedName{Name: resourceName + "-dashboard", Namespace: resourceNamespace}
			Expect(k8sClient.Get(ctx, apiKey, &appsv1.Deployment{})).To(Succeed())
			Expect(k8sClient.Get(ctx, dashKey, &appsv1.Deployment{})).To(Succeed())
			Expect(k8sClient.Get(ctx, apiKey, &corev1.Service{})).To(Succeed())
			Expect(k8sClient.Get(ctx, dashKey, &corev1.Service{})).To(Succeed())
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.Phase).To(Equal(phaseProvisioning))
			Expect(ti.Status.ObservedGeneration).To(Equal(ti.Generation))

			By("pods reporting ready flips the phase to Ready")
			markReady := func(k types.NamespacedName) {
				d := &appsv1.Deployment{}
				Expect(k8sClient.Get(ctx, k, d)).To(Succeed())
				d.Status.ReadyReplicas = 1
				d.Status.Replicas = 1
				Expect(k8sClient.Status().Update(ctx, d)).To(Succeed())
			}
			markReady(apiKey)
			markReady(dashKey)
			reconcileOnce()
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.Phase).To(Equal(phaseReady))
			Expect(ti.Status.ComponentStatus.API.Ready).To(Equal(int32(1)))
			Expect(meta.IsStatusConditionTrue(ti.Status.Conditions, condReady)).To(BeTrue())

			By("reconcile is idempotent (SSA re-apply is a no-op)")
			reconcileOnce()

			By("a finished migration Job that Kubernetes cleans up is not run again")
			job := &batchv1.Job{}
			jobKey := types.NamespacedName{Name: migrationJobName(ti), Namespace: resourceNamespace}
			Expect(k8sClient.Get(ctx, jobKey, job)).To(Succeed())
			Expect(k8sClient.Delete(ctx, job, client.PropagationPolicy(metav1.DeletePropagationBackground))).To(Succeed())
			reconcileOnce()
			Expect(errors.IsNotFound(k8sClient.Get(ctx, jobKey, job))).To(BeTrue())
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.Phase).To(Equal(phaseReady))

			By("a new version migrates before its api rolls out")
			ti.Spec.Version = "0.3.0"
			Expect(k8sClient.Update(ctx, ti)).To(Succeed())
			reconcileOnce()
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: migrationJobName(ti), Namespace: resourceNamespace}, job)).To(Succeed())
			Expect(k8sClient.Get(ctx, apiKey, dep)).To(Succeed())
			Expect(dep.Spec.Template.Spec.Containers[0].Image).To(HaveSuffix(":0.2.0"))
			finishMigration(ctx, key)
			reconcileOnce()

			By("SSA heals drift on owned fields")
			apiDep := &appsv1.Deployment{}
			Expect(k8sClient.Get(ctx, apiKey, apiDep)).To(Succeed())
			five := int32(5)
			apiDep.Spec.Replicas = &five
			Expect(k8sClient.Update(ctx, apiDep)).To(Succeed())
			reconcileOnce()
			Expect(k8sClient.Get(ctx, apiKey, apiDep)).To(Succeed())
			Expect(*apiDep.Spec.Replicas).To(Equal(int32(1)))

			By("enabling MCP deploys it with its limits, and disabling removes it")
			mcpKey := types.NamespacedName{Name: resourceName + "-mcp", Namespace: resourceNamespace}
			Expect(errors.IsNotFound(k8sClient.Get(ctx, mcpKey, &appsv1.Deployment{}))).To(BeTrue())
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			ti.Spec.Components.MCP = appsv1alpha1.MCPSpec{Enabled: true, ReadOnly: true, Toolsets: []string{"database", "diagnostics"}}
			Expect(k8sClient.Update(ctx, ti)).To(Succeed())
			reconcileOnce()
			mcpDep := &appsv1.Deployment{}
			Expect(k8sClient.Get(ctx, mcpKey, mcpDep)).To(Succeed())
			Expect(k8sClient.Get(ctx, mcpKey, &corev1.Service{})).To(Succeed())
			Expect(mcpDep.Spec.Template.Spec.Containers[0].Env).To(ContainElements(
				corev1.EnvVar{Name: "TRUSS_API_URL", Value: "http://" + resourceName + "-api:8787"},
				corev1.EnvVar{Name: "TRUSS_MCP_READ_ONLY", Value: "true"},
				corev1.EnvVar{Name: "TRUSS_MCP_TOOLSETS", Value: "database,diagnostics"},
			))
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.ComponentStatus.MCP).NotTo(BeNil())
			ti.Spec.Components.MCP.Enabled = false
			Expect(k8sClient.Update(ctx, ti)).To(Succeed())
			reconcileOnce()
			Expect(errors.IsNotFound(k8sClient.Get(ctx, mcpKey, &appsv1.Deployment{}))).To(BeTrue())
			Expect(errors.IsNotFound(k8sClient.Get(ctx, mcpKey, &corev1.Service{}))).To(BeTrue())

			By("delete + reconcile removes the finalizer and the object")
			Expect(k8sClient.Delete(ctx, ti)).To(Succeed())
			reconcileOnce()
			Expect(errors.IsNotFound(k8sClient.Get(ctx, key, ti))).To(BeTrue())
		})
	})

	Context("resilience options", func() {
		const (
			resName = "res-resource"
			ns      = "default"
		)
		ctx := context.Background()
		rkey := types.NamespacedName{Name: resName, Namespace: ns}

		It("applies ingress, PDBs, and topology-spread when enabled", func() {
			Expect(k8sClient.Create(ctx, &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{Name: "res-db", Namespace: ns},
				Data:       map[string][]byte{"database-url": []byte("postgres://x")},
			})).To(Succeed())
			minAvail := intstr.FromInt32(1)
			Expect(k8sClient.Create(ctx, &appsv1alpha1.TrussInstance{
				ObjectMeta: metav1.ObjectMeta{Name: resName, Namespace: ns},
				Spec: appsv1alpha1.TrussInstanceSpec{
					Version:   "0.2.0",
					PublicURL: "https://res.truss.binarysquad.org",
					Dependencies: appsv1alpha1.Dependencies{
						Postgres: appsv1alpha1.DepSpec{Mode: "byo", ExistingSecret: "res-db"},
					},
					Resilience: appsv1alpha1.Resilience{
						PDB:            appsv1alpha1.PDBSpec{Enabled: true, MinAvailable: &minAvail},
						TopologySpread: true,
					},
					Ingress:    appsv1alpha1.IngressSpec{Enabled: true},
					Components: appsv1alpha1.Components{MCP: appsv1alpha1.MCPSpec{Enabled: true}},
					Observability: appsv1alpha1.ObservabilitySpec{
						OTLPEndpoint:   "http://otel-collector:4318",
						ServiceMonitor: true, // envtest has no Prometheus CRDs → must skip gracefully
						PrometheusRule: true,

						GrafanaDashboard: true,
					},
				},
			})).To(Succeed())

			r := &TrussInstanceReconciler{Client: k8sClient, Scheme: k8sClient.Scheme()}
			for i := range 3 { // finalizer, migrate, then apply
				if i == 2 {
					finishMigration(ctx, rkey)
				}
				_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: rkey})
				Expect(err).NotTo(HaveOccurred())
			}

			By("ingress exists with the publicURL host")
			ing := &networkingv1.Ingress{}
			Expect(k8sClient.Get(ctx, rkey, ing)).To(Succeed())
			Expect(ing.Spec.Rules[0].Host).To(Equal("res.truss.binarysquad.org"))
			Expect(ing.Spec.Rules[0].HTTP.Paths[0].Path).To(Equal("/mcp"))

			By("the Grafana dashboard is created, then removed when switched off")
			dash := types.NamespacedName{Name: resName + "-api-dashboard", Namespace: ns}
			Expect(k8sClient.Get(ctx, dash, &corev1.ConfigMap{})).To(Succeed())
			live := &appsv1alpha1.TrussInstance{}
			Expect(k8sClient.Get(ctx, rkey, live)).To(Succeed())
			live.Spec.Observability.GrafanaDashboard = false
			Expect(k8sClient.Update(ctx, live)).To(Succeed())
			_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: rkey})
			Expect(err).NotTo(HaveOccurred())
			Expect(errors.IsNotFound(k8sClient.Get(ctx, dash, &corev1.ConfigMap{}))).To(BeTrue())

			By("PDBs exist for both components")
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: resName + "-api", Namespace: ns}, &policyv1.PodDisruptionBudget{})).To(Succeed())
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: resName + "-dashboard", Namespace: ns}, &policyv1.PodDisruptionBudget{})).To(Succeed())

			By("api deployment carries topology-spread constraints")
			dep := &appsv1.Deployment{}
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: resName + "-api", Namespace: ns}, dep)).To(Succeed())
			Expect(dep.Spec.Template.Spec.TopologySpreadConstraints).To(HaveLen(2))

			By("otlp endpoint is injected into the api container env")
			var otlp string
			for _, e := range dep.Spec.Template.Spec.Containers[0].Env {
				if e.Name == "OTEL_EXPORTER_OTLP_ENDPOINT" {
					otlp = e.Value
				}
			}
			Expect(otlp).To(Equal("http://otel-collector:4318"))
		})
	})

	Context("podTemplate security floor", func() {
		const (
			resName = "sec-resource"
			ns      = "default"
		)
		ctx := context.Background()
		key := types.NamespacedName{Name: resName, Namespace: ns}

		It("clamps privilege-escalation fields even when the podTemplate override sets them", func() {
			Expect(k8sClient.Create(ctx, &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{Name: "sec-db", Namespace: ns},
				Data:       map[string][]byte{"database-url": []byte("postgres://x")},
			})).To(Succeed())

			// A hostile/careless override trying to open a node-escape path.
			override := &runtime.RawExtension{Raw: []byte(`{"spec":{"hostNetwork":true,"hostPID":true,"containers":[{"name":"api","securityContext":{"privileged":true,"allowPrivilegeEscalation":true}}]}}`)}
			Expect(k8sClient.Create(ctx, &appsv1alpha1.TrussInstance{
				ObjectMeta: metav1.ObjectMeta{Name: resName, Namespace: ns},
				Spec: appsv1alpha1.TrussInstanceSpec{
					Version: "0.2.0",
					Dependencies: appsv1alpha1.Dependencies{
						Postgres: appsv1alpha1.DepSpec{Mode: "byo", ExistingSecret: "sec-db"},
					},
					Components: appsv1alpha1.Components{
						API: appsv1alpha1.ComponentSpec{PodTemplate: override},
					},
				},
			})).To(Succeed())

			r := &TrussInstanceReconciler{Client: k8sClient, Scheme: k8sClient.Scheme()}
			for i := range 3 { // finalizer, migrate, then apply
				if i == 2 {
					finishMigration(ctx, key)
				}
				_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: key})
				Expect(err).NotTo(HaveOccurred())
			}

			dep := &appsv1.Deployment{}
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: resName + "-api", Namespace: ns}, dep)).To(Succeed())
			ps := dep.Spec.Template.Spec
			Expect(ps.HostNetwork).To(BeFalse())
			Expect(ps.HostPID).To(BeFalse())
			sc := ps.Containers[0].SecurityContext
			Expect(sc).NotTo(BeNil())
			Expect(*sc.Privileged).To(BeFalse())
			Expect(*sc.AllowPrivilegeEscalation).To(BeFalse())
		})
	})

	Context("operator-managed postgres (CloudNativePG)", func() {
		const (
			resName = "managed-resource"
			ns      = "default"
		)
		ctx := context.Background()
		key := types.NamespacedName{Name: resName, Namespace: ns}

		It("gates the app tier when the CloudNativePG CRD is absent and targets the -app secret", func() {
			Expect(k8sClient.Create(ctx, &appsv1alpha1.TrussInstance{
				ObjectMeta: metav1.ObjectMeta{Name: resName, Namespace: ns},
				Spec: appsv1alpha1.TrussInstanceSpec{
					Version: "0.2.0",
					Scaling: appsv1alpha1.Scaling{Profile: "medium"},
					Dependencies: appsv1alpha1.Dependencies{
						Postgres: appsv1alpha1.DepSpec{Mode: "managed"},
					},
				},
			})).To(Succeed())

			r := &TrussInstanceReconciler{Client: k8sClient, Scheme: k8sClient.Scheme()}
			reconcile2 := func() {
				for i := 0; i < 2; i++ { // finalizer, then the managed-dep gate
					_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: key})
					Expect(err).NotTo(HaveOccurred())
				}
			}

			By("gating with a clear reason while CloudNativePG is not installed (envtest has no CNPG CRD)")
			reconcile2()
			ti := &appsv1alpha1.TrussInstance{}
			Expect(k8sClient.Get(ctx, key, ti)).To(Succeed())
			Expect(ti.Status.Phase).To(Equal(phasePending))
			cond := meta.FindStatusCondition(ti.Status.Conditions, condDependenciesReady)
			Expect(cond).NotTo(BeNil())
			Expect(cond.Status).To(Equal(metav1.ConditionFalse))
			Expect(cond.Reason).To(Equal("CloudNativePGNotInstalled"))

			By("not rolling the app tier until the database is ready")
			Expect(errors.IsNotFound(
				k8sClient.Get(ctx, types.NamespacedName{Name: resName + "-api", Namespace: ns}, &appsv1.Deployment{}),
			)).To(BeTrue())
		})
	})
})
