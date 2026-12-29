package controller

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

func TestPodTemplateAddsEnvWithoutMixingEntries(t *testing.T) {
	secret := &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{Key: "k"}}
	base := corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{
		Name: "api",
		Env:  []corev1.EnvVar{{Name: "PLAIN", Value: "1"}, {Name: "FROM_SECRET", ValueFrom: secret}, {Name: "LAST", Value: "2"}},
	}}}}
	override := &runtime.RawExtension{Raw: []byte(`{"spec":{"containers":[{"name":"api","env":[{"name":"ADDED","value":"3"},{"name":"LAST","value":"4"}]}]}}`)}

	out, err := applyPodTemplateOverride(base, override)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]corev1.EnvVar{}
	for _, e := range out.Spec.Containers[0].Env {
		if e.Value != "" && e.ValueFrom != nil {
			t.Errorf("%s has both a value and a source", e.Name)
		}
		got[e.Name] = e
	}
	if len(got) != 4 || got["PLAIN"].Value != "1" || got["FROM_SECRET"].ValueFrom == nil || got["ADDED"].Value != "3" || got["LAST"].Value != "4" {
		t.Errorf("unexpected env: %+v", out.Spec.Containers[0].Env)
	}
	if base.Spec.Containers[0].Env[0].Name != "PLAIN" {
		t.Error("the generated template was changed")
	}
}
