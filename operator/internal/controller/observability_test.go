package controller

import (
	"os"
	"testing"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

func TestObservabilityAssetsMatchChart(t *testing.T) {
	for file, embedded := range map[string]string{
		"../../../charts/truss/files/observability/alerts.yaml": string(alertRules),
		"../../../charts/truss/dashboards/truss-api.json":       apiDashboard,
	} {
		chart, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if string(chart) != embedded {
			t.Errorf("%s differs from internal/controller/assets; copy the chart file over", file)
		}
	}
}

func TestPrometheusRuleCarriesTheSharedAlerts(t *testing.T) {
	scheme := runtime.NewScheme()
	if err := appsv1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	r := &TrussInstanceReconciler{Scheme: scheme}
	rule, err := r.desiredPrometheusRule(&appsv1alpha1.TrussInstance{ObjectMeta: metav1.ObjectMeta{Name: "t", UID: "u"}})
	if err != nil {
		t.Fatal(err)
	}
	groups := rule.Object["spec"].(map[string]any)["groups"].([]any)
	if len(groups) != 2 {
		t.Fatalf("groups = %d, want 2", len(groups))
	}
}
