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
	"fmt"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

const (
	changeFailover   = "Failover"
	changeSwitchover = "Switchover"
	changeUnknown    = "Unknown"
)

// cnpgTransitions maps the CloudNativePG phases during which the primary changes.
var cnpgTransitions = map[string]string{
	"Failing over":           changeFailover,
	"Switchover in progress": changeSwitchover,
}

// observeDatabase copies the state of the CNPG Cluster into ti.Status.Database and reports a
// change of primary. CNPG decides and carries out failovers; Truss only makes them visible.
// It returns whether the database had been fully ready before this call.
func observeDatabase(ti *appsv1alpha1.TrussInstance, cluster *unstructured.Unstructured, event func(*appsv1alpha1.TrussInstance, string, string, string)) bool {
	str := func(f string) string { v, _, _ := unstructured.NestedString(cluster.Object, "status", f); return v }
	num := func(path ...string) int64 { v, _, _ := unstructured.NestedInt64(cluster.Object, path...); return v }

	if ti.Status.Database == nil {
		ti.Status.Database = &appsv1alpha1.DatabaseStatus{}
	}
	db := ti.Status.Database
	provisioned := meta.FindStatusCondition(ti.Status.Conditions, condDatabaseRedundant) != nil

	db.Desired = num("spec", "instances")
	db.Ready = num("status", "readyInstances")
	databaseInstances.WithLabelValues(ti.Namespace, ti.Name, "desired").Set(float64(db.Desired))
	databaseInstances.WithLabelValues(ti.Namespace, ti.Name, "ready").Set(float64(db.Ready))

	// Start every kind at zero, so that the first change shows as an increase.
	for _, kind := range []string{changeFailover, changeSwitchover, changeUnknown} {
		databasePrimaryChanges.WithLabelValues(ti.Namespace, ti.Name, kind).Add(0)
	}
	// CNPG keeps the phase for a while after the new primary is in place.
	moving := str("targetPrimary") != str("currentPrimary") || str("currentPrimary") != db.Primary
	if kind := cnpgTransitions[str("phase")]; kind != "" && moving {
		db.Transition = kind
	}
	if primary := str("currentPrimary"); primary != "" && primary != db.Primary {
		if db.Primary != "" {
			change := &appsv1alpha1.DatabaseChange{Kind: db.Transition, From: db.Primary, To: primary, Time: metav1.Now()}
			if change.Kind == "" {
				change.Kind = changeUnknown
			}
			db.LastChange = change
			databasePrimaryChanges.WithLabelValues(ti.Namespace, ti.Name, change.Kind).Inc()
			severity := corev1.EventTypeWarning
			if change.Kind == changeSwitchover {
				severity = corev1.EventTypeNormal
			}
			event(ti, severity, "Database"+change.Kind, fmt.Sprintf("the database primary moved from %s to %s", change.From, change.To))
		}
		db.Primary, db.Transition = primary, ""
	}
	if t := num("status", "timelineID"); t > 0 {
		db.Timeline = t
	}

	switch {
	case db.Desired > 0 && db.Ready >= db.Desired:
		// Back to normal: forget a transition that ended without a new primary.
		db.Transition = ""
		setCondition(ti, condDatabaseRedundant, metav1.ConditionTrue, "AllInstancesReady", fmt.Sprintf("%d of %d database instances are ready", db.Ready, db.Desired))
	case provisioned:
		setCondition(ti, condDatabaseRedundant, metav1.ConditionFalse, "InstancesMissing", fmt.Sprintf("%d of %d database instances are ready", db.Ready, db.Desired))
	}
	return provisioned
}
