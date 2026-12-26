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
	_ "embed"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/yaml"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

// Copies of the Helm chart's files; a test keeps them identical.
var (
	//go:embed assets/alerts.yaml
	alertRules []byte
	//go:embed assets/truss-api.json
	apiDashboard string
)

// Prometheus-operator GVKs the operator can create when asked (and when the CRDs exist).
var (
	serviceMonitorGVK = schema.GroupVersionKind{Group: "monitoring.coreos.com", Version: "v1", Kind: "ServiceMonitor"}
	prometheusRuleGVK = schema.GroupVersionKind{Group: "monitoring.coreos.com", Version: "v1", Kind: "PrometheusRule"}
)

// crdPresent reports whether a kind is registered in the cluster, so the operator can
// skip Prometheus-operator objects gracefully on clusters that don't run it.
func (r *TrussInstanceReconciler) crdPresent(gvk schema.GroupVersionKind) bool {
	_, err := r.RESTMapper().RESTMapping(gvk.GroupKind(), gvk.Version)
	return err == nil
}

func labelsAsAny(m map[string]string) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func (r *TrussInstanceReconciler) desiredServiceMonitor(ti *appsv1alpha1.TrussInstance) (*unstructured.Unstructured, error) {
	labels := componentLabels(ti, "api")
	sm := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "monitoring.coreos.com/v1",
		"kind":       "ServiceMonitor",
		"metadata":   map[string]any{"name": ti.Name + "-api", "namespace": ti.Namespace, "labels": labelsAsAny(labels)},
		"spec": map[string]any{
			"selector":  map[string]any{"matchLabels": labelsAsAny(labels)},
			"endpoints": []any{map[string]any{"port": "http", "path": "/metrics", "interval": "30s"}},
		},
	}}
	if err := controllerutil.SetControllerReference(ti, sm, r.Scheme); err != nil {
		return nil, err
	}
	return sm, nil
}

func (r *TrussInstanceReconciler) desiredPrometheusRule(ti *appsv1alpha1.TrussInstance) (*unstructured.Unstructured, error) {
	var spec map[string]any
	if err := yaml.Unmarshal(alertRules, &spec); err != nil {
		return nil, err
	}
	rule := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "monitoring.coreos.com/v1",
		"kind":       "PrometheusRule",
		"metadata":   map[string]any{"name": ti.Name + "-api", "namespace": ti.Namespace, "labels": labelsAsAny(componentLabels(ti, "api"))},
		"spec":       spec,
	}}
	if err := controllerutil.SetControllerReference(ti, rule, r.Scheme); err != nil {
		return nil, err
	}
	return rule, nil
}

// desiredDashboard is the Grafana dashboard as a ConfigMap, found by the Grafana sidecar through its label.
func (r *TrussInstanceReconciler) desiredDashboard(ti *appsv1alpha1.TrussInstance) (*corev1.ConfigMap, error) {
	labels := componentLabels(ti, "api")
	labels["grafana_dashboard"] = "1"
	cm := &corev1.ConfigMap{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"},
		ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-api-dashboard", Namespace: ti.Namespace, Labels: labels},
		Data:       map[string]string{"truss-api.json": apiDashboard},
	}
	if err := controllerutil.SetControllerReference(ti, cm, r.Scheme); err != nil {
		return nil, err
	}
	return cm, nil
}

// desiredObservability returns the monitoring objects requested via the spec.
// The caller skips any whose CRD is absent, so this never fails on a plain cluster.
func (r *TrussInstanceReconciler) desiredObservability(ti *appsv1alpha1.TrussInstance) ([]client.Object, error) {
	var objs []client.Object
	if ti.Spec.Observability.ServiceMonitor {
		sm, err := r.desiredServiceMonitor(ti)
		if err != nil {
			return nil, err
		}
		objs = append(objs, sm)
	}
	if ti.Spec.Observability.PrometheusRule {
		pr, err := r.desiredPrometheusRule(ti)
		if err != nil {
			return nil, err
		}
		objs = append(objs, pr)
	}
	if ti.Spec.Observability.GrafanaDashboard {
		cm, err := r.desiredDashboard(ti)
		if err != nil {
			return nil, err
		}
		objs = append(objs, cm)
	}
	return objs, nil
}

// removeDisabledObservability deletes monitoring objects this instance owns whose switch is off.
func (r *TrussInstanceReconciler) removeDisabledObservability(ctx context.Context, ti *appsv1alpha1.TrussInstance) error {
	obs := ti.Spec.Observability
	var off []client.Object
	monitoring := func(gvk schema.GroupVersionKind) {
		if r.crdPresent(gvk) {
			o := &unstructured.Unstructured{}
			o.SetGroupVersionKind(gvk)
			o.SetName(ti.Name + "-api")
			off = append(off, o)
		}
	}
	if !obs.ServiceMonitor {
		monitoring(serviceMonitorGVK)
	}
	if !obs.PrometheusRule {
		monitoring(prometheusRuleGVK)
	}
	if !obs.GrafanaDashboard {
		off = append(off, &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-api-dashboard"}})
	}
	for _, o := range off {
		o.SetNamespace(ti.Namespace)
		if err := r.deleteOwned(ctx, ti, o); err != nil {
			return err
		}
	}
	return nil
}
