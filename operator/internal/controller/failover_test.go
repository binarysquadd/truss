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
	"testing"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

func cnpgState(phase, primary string, timeline, ready int64) *unstructured.Unstructured {
	target := primary
	if phase == "Failing over" && timeline == 1 {
		target = "pending"
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"spec":   map[string]any{"instances": int64(3)},
		"status": map[string]any{"phase": phase, "currentPrimary": primary, "targetPrimary": target, "timelineID": timeline, "readyInstances": ready},
	}}
}

func TestObserveDatabase(t *testing.T) {
	ti := newTI("x", appsv1alpha1.DepSpec{Mode: "managed"}, "medium")
	var events []string
	see := func(phase, primary string, timeline, ready int64) bool {
		return observeDatabase(ti, cnpgState(phase, primary, timeline, ready), func(_ *appsv1alpha1.TrussInstance, _, reason, _ string) {
			events = append(events, reason)
		})
	}
	const healthy = "Cluster in healthy state"

	if see("Setting up primary", "", 0, 0) || see("Creating a new replica", "x-pg-1", 1, 1) {
		t.Fatal("a cluster that was never complete must count as being set up")
	}
	if meta.FindStatusCondition(ti.Status.Conditions, condDatabaseRedundant) != nil {
		t.Fatal("no redundancy condition expected during the first setup")
	}
	see(healthy, "x-pg-1", 1, 3)

	// The old primary is lost.
	if !see("Failing over", "x-pg-1", 1, 2) {
		t.Fatal("losing an instance must not count as first setup")
	}
	db := ti.Status.Database
	if db.Transition != changeFailover {
		t.Errorf("transition = %q while failing over", db.Transition)
	}
	see("Failing over", "x-pg-2", 2, 2)
	see("Failing over", "x-pg-2", 2, 2)
	if db.Transition != "" {
		t.Errorf("transition = %q after the new primary took over", db.Transition)
	}
	if db.LastChange == nil || db.LastChange.Kind != changeFailover || db.LastChange.From != "x-pg-1" || db.LastChange.To != "x-pg-2" {
		t.Fatalf("lastChange = %+v, want a failover from x-pg-1 to x-pg-2", db.LastChange)
	}
	if db.Timeline != 2 {
		t.Errorf("timeline = %d, want 2", db.Timeline)
	}
	if !meta.IsStatusConditionFalse(ti.Status.Conditions, condDatabaseRedundant) {
		t.Error("DatabaseRedundant should be False with 2 of 3 instances")
	}
	see(healthy, "x-pg-2", 2, 3)
	if !meta.IsStatusConditionTrue(ti.Status.Conditions, condDatabaseRedundant) {
		t.Error("DatabaseRedundant should be True again")
	}

	// A planned change, then one nobody saw happen.
	see("Switchover in progress", "x-pg-3", 3, 2)
	see(healthy, "x-pg-1", 4, 3)
	want := []string{"DatabaseFailover", "DatabaseSwitchover", "DatabaseUnknown"}
	if len(events) != len(want) {
		t.Fatalf("events = %v, want %v", events, want)
	}
	for i := range want {
		if events[i] != want[i] {
			t.Errorf("event %d = %s, want %s", i, events[i], want[i])
		}
	}
}

func TestManagedPostgresDurability(t *testing.T) {
	scheme := runtime.NewScheme()
	if err := appsv1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	r := &TrussInstanceReconciler{Scheme: scheme}
	for _, tc := range []struct {
		profile, durability string
		want                bool
	}{{"medium", "", true}, {"large", "safe", true}, {"medium", "fast", false}, {"small", "safe", false}} {
		ti := newTI("x", appsv1alpha1.DepSpec{Mode: "managed"}, tc.profile)
		ti.UID = "u"
		ti.Spec.Resilience.DatabaseDurability = tc.durability
		u, err := r.desiredManagedPostgres(ti)
		if err != nil {
			t.Fatal(err)
		}
		quorum, _, _ := unstructured.NestedBool(u.Object, "spec", "postgresql", "synchronous", "failoverQuorum")
		if quorum != tc.want {
			t.Errorf("%s/%s: quorum = %v, want %v", tc.profile, tc.durability, quorum, tc.want)
		}
	}
}
