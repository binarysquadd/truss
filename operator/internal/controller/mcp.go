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
	"fmt"
	"strconv"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

const (
	mcpImageRepo = "ghcr.io/binarysquadd/truss-mcp"
	mcpPort      = int32(8765)
	mcpComponent = "mcp"
)

func mcpReplicas(ti *appsv1alpha1.TrussInstance) int32 {
	return max(ti.Spec.Components.MCP.Replicas, 1)
}

// desiredMCP builds the MCP server's Deployment and Service. It holds no credentials:
// every caller sends its own Truss key, which is passed on to the api.
func (r *TrussInstanceReconciler) desiredMCP(ti *appsv1alpha1.TrussInstance) ([]client.Object, error) {
	spec := ti.Spec.Components.MCP
	labels := componentLabels(ti, mcpComponent)
	replicas := mcpReplicas(ti)
	resources := managedDepResources()
	if spec.Resources != nil {
		resources = *spec.Resources
	}
	tmpl := corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{Labels: labels},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name:  mcpComponent,
				Image: mcpImageRepo + ":" + ti.Spec.Version,
				Env: []corev1.EnvVar{
					{Name: "TRUSS_API_URL", Value: fmt.Sprintf("http://%s-api:%d", ti.Name, apiPort)},
					{Name: "MCP_PORT", Value: strconv.Itoa(int(mcpPort))},
					{Name: "TRUSS_MCP_READ_ONLY", Value: strconv.FormatBool(spec.ReadOnly)},
					{Name: "TRUSS_MCP_TOOLSETS", Value: strings.Join(spec.Toolsets, ",")},
				},
				Ports:           []corev1.ContainerPort{{Name: "http", ContainerPort: mcpPort}},
				Resources:       resources,
				ReadinessProbe:  httpGetProbe("/health", mcpPort),
				SecurityContext: hardenedContainerSecurity(),
			}},
			SecurityContext: hardenedPodSecurity(),
		},
	}
	if ti.Spec.Resilience.TopologySpread {
		tmpl.Spec.TopologySpreadConstraints = topologyConstraints(labels)
	}
	dep := &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: ti.Name + "-" + mcpComponent, Namespace: ti.Namespace, Labels: labels},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: labels},
			Template: tmpl,
		},
	}
	if err := controllerutil.SetControllerReference(ti, dep, r.Scheme); err != nil {
		return nil, err
	}
	svc, err := r.desiredService(ti, mcpComponent, mcpPort)
	if err != nil {
		return nil, err
	}
	return []client.Object{dep, svc}, nil
}

// removeMCP deletes the MCP objects this instance owns, so switching it off really closes
// the endpoint. Objects with the same name that belong to something else are left alone.
func (r *TrussInstanceReconciler) removeMCP(ctx context.Context, ti *appsv1alpha1.TrussInstance) error {
	meta := metav1.ObjectMeta{Name: ti.Name + "-" + mcpComponent, Namespace: ti.Namespace}
	for _, obj := range []client.Object{&appsv1.Deployment{ObjectMeta: meta}, &corev1.Service{ObjectMeta: meta}} {
		if err := r.deleteOwned(ctx, ti, obj); err != nil {
			return err
		}
	}
	return nil
}

// deleteOwned deletes obj if it exists and this instance controls it.
func (r *TrussInstanceReconciler) deleteOwned(ctx context.Context, ti *appsv1alpha1.TrussInstance, obj client.Object) error {
	if err := r.Get(ctx, client.ObjectKeyFromObject(obj), obj); err != nil {
		return client.IgnoreNotFound(err)
	}
	if !metav1.IsControlledBy(obj, ti) {
		return nil
	}
	return client.IgnoreNotFound(r.Delete(ctx, obj))
}
