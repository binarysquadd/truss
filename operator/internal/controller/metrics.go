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
	"github.com/prometheus/client_golang/prometheus"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/metrics"

	appsv1alpha1 "github.com/binarysquadd/truss/operator/api/v1alpha1"
)

// reconcileTotal counts TrussInstance reconciliations by outcome. It is exposed on
// the controller-runtime metrics endpoint (/metrics), alongside the built-in
// controller_runtime_* metrics, and scraped via the shipped ServiceMonitor.
var reconcileTotal = prometheus.NewCounterVec(
	prometheus.CounterOpts{
		Name: "truss_operator_reconcile_total",
		Help: "Total TrussInstance reconciliations by result (success|error).",
	},
	[]string{"result"},
)

var (
	databaseInstances = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "truss_operator_database_instances",
		Help: "Managed Postgres instances by state (desired|ready).",
	}, []string{"namespace", "name", "state"})
	databasePrimaryChanges = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "truss_operator_database_primary_changes_total",
		Help: "Changes of the managed Postgres primary by kind (Failover|Switchover|Unknown).",
	}, []string{"namespace", "name", "kind"})
	databaseArchiving = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "truss_operator_database_archiving",
		Help: "1 while the changes of a managed Postgres reach its backup archive, 0 when they do not.",
	}, []string{"namespace", "name"})
	databaseRecovery = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "truss_operator_database_recovery_timestamp_seconds",
		Help: "What a managed Postgres can be restored to, by point (earliest|last_archived|last_backup).",
	}, []string{"namespace", "name", "point"})
)

func init() {
	metrics.Registry.MustRegister(reconcileTotal, databaseInstances, databasePrimaryChanges, databaseArchiving, databaseRecovery)
}

func recordBackupMetrics(ti *appsv1alpha1.TrussInstance, archiving metav1.ConditionStatus) {
	if archiving != metav1.ConditionUnknown {
		value := 0.0
		if archiving == metav1.ConditionTrue {
			value = 1
		}
		databaseArchiving.WithLabelValues(ti.Namespace, ti.Name).Set(value)
	}
	window := ti.Status.Database.Recovery
	for point, at := range map[string]*metav1.Time{"earliest": window.Earliest, "last_archived": window.LastArchived, "last_backup": window.LastBackup} {
		if at != nil {
			databaseRecovery.WithLabelValues(ti.Namespace, ti.Name, point).Set(float64(at.Unix()))
		}
	}
}

func forgetBackupMetrics(ti *appsv1alpha1.TrussInstance) {
	labels := prometheus.Labels{"namespace": ti.Namespace, "name": ti.Name}
	databaseArchiving.DeletePartialMatch(labels)
	databaseRecovery.DeletePartialMatch(labels)
}

// forgetDatabaseMetrics stops a deleted instance from keeping an alert alive.
func forgetDatabaseMetrics(ti *appsv1alpha1.TrussInstance) {
	labels := prometheus.Labels{"namespace": ti.Namespace, "name": ti.Name}
	databaseInstances.DeletePartialMatch(labels)
	databasePrimaryChanges.DeletePartialMatch(labels)
	forgetBackupMetrics(ti)
}
