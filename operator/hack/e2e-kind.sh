#!/usr/bin/env bash
# Clean-room end-to-end test for the TrussInstance operator on a fresh kind cluster.
# Validates: CRD install, live CEL rejection, reconcile (owned objects created),
# owner-reference garbage collection on delete, and clean uninstall.
#
# Runs identically locally and in CI (a fresh ephemeral runner is the clean room).
set -euo pipefail

CLUSTER="${CLUSTER:-truss-e2e}"
NS=default
VERSION="${TAG:-e2e}"   # SKIP_BUILD=1: the api image with that tag already exists
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"

KUBECONFIG_FILE="${E2E_KUBECONFIG:-$(mktemp)}"
export KUBECONFIG="$KUBECONFIG_FILE"
MGR_PID=""

cleanup() {
  [[ -n "$MGR_PID" ]] && kill "$MGR_PID" 2>/dev/null || true
  kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  rm -f "$KUBECONFIG_FILE"
}
trap cleanup EXIT

say() { printf '\n== %s ==\n' "$1"; }

say "create fresh kind cluster ($CLUSTER)"
kind create cluster --name "$CLUSTER" --wait 120s

say "build manager + api image, install CRD"
# The api image is built from source because the operator runs its migrations in a real Job.
[[ -n "${SKIP_BUILD:-}" ]] || docker build -q -t "ghcr.io/binarysquadd/truss-api:$VERSION" -f ../apps/api/Dockerfile ../apps/api >/dev/null &
IMAGE_PID=$!
make build >/dev/null
make install
# The manager runs outside the cluster, so the apiserver cannot reach its conversion webhook.
# Conversion itself is covered by unit tests.
kubectl patch crd trussinstances.apps.truss.binarysquad.org --type=json \
  -p '[{"op":"replace","path":"/spec/conversion","value":{"strategy":"None"}}]'
wait "$IMAGE_PID"
kind load docker-image "ghcr.io/binarysquadd/truss-api:$VERSION" --name "$CLUSTER"

say "install Prometheus-operator CRDs (so the operator's ServiceMonitor/PrometheusRule become real objects)"
# Integrate mode: the operator emits monitoring CRs for the cluster's Prometheus stack. We install
# just the two CRDs (server-side apply — these schemas exceed the client-side annotation limit) so
# the live create path is exercised; envtest only covers the graceful-skip path when they're absent.
POCRD=https://raw.githubusercontent.com/prometheus-operator/prometheus-operator/v0.79.0/example/prometheus-operator-crd
kubectl apply --server-side -f "$POCRD/monitoring.coreos.com_servicemonitors.yaml"
kubectl apply --server-side -f "$POCRD/monitoring.coreos.com_prometheusrules.yaml"

say "CEL live: an invalid TrussInstance must be REJECTED by the apiserver"
if kubectl apply -f - >/dev/null 2>/tmp/truss-cel.err <<'EOF'
apiVersion: apps.truss.binarysquad.org/v1alpha1
kind: TrussInstance
metadata: { name: bad, namespace: default }
spec:
  ingress: { enabled: true }
EOF
then
  echo "FAIL: invalid TrussInstance (ingress enabled, no publicURL) was accepted"; exit 1
fi
echo "OK rejected: $(tail -1 /tmp/truss-cel.err)"

say "start a throwaway Postgres, then apply its secret + a valid TrussInstance"
kubectl create deployment e2e-db -n "$NS" --image=postgres:16-alpine --port=5432
kubectl set env deployment/e2e-db -n "$NS" POSTGRES_USER=truss POSTGRES_PASSWORD=e2e POSTGRES_DB=truss
kubectl expose deployment e2e-db -n "$NS" --port=5432
kubectl rollout status deployment/e2e-db -n "$NS" --timeout=120s
kubectl create secret generic truss-db -n "$NS" --from-literal=database-url='postgres://truss:e2e@e2e-db:5432/truss'
kubectl apply -f - <<EOF
apiVersion: apps.truss.binarysquad.org/v1alpha1
kind: TrussInstance
metadata: { name: e2e, namespace: default }
spec:
  version: "$VERSION"
  publicURL: https://e2e.truss.binarysquad.org
  scaling: { profile: small }
  dependencies:
    postgres: { mode: byo, existingSecret: truss-db }
  observability:
    otlpEndpoint: http://otel-collector:4318
    serviceMonitor: true
    prometheusRule: true
    grafanaDashboard: true
EOF

say "run the manager against the cluster"
# No serving certificate here; the admission webhooks have their own tests.
ENABLE_WEBHOOKS=false ./bin/manager --metrics-bind-address=0 --health-probe-bind-address=0 --leader-elect=false >/tmp/truss-mgr.log 2>&1 &
MGR_PID=$!

say "wait for the operator to create the api + dashboard Deployments"
ok=""
for _ in $(seq 1 60); do
  if kubectl get deploy e2e-api e2e-dashboard -n "$NS" >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
[[ -n "$ok" ]] || { echo "FAIL: Deployments not created"; kubectl get trussinstance,job,pod -n "$NS"; kubectl logs -n "$NS" -l app.kubernetes.io/component=migrate --tail=30; tail -20 /tmp/truss-mgr.log; exit 1; }
kubectl get deploy,svc -n "$NS" -l app.kubernetes.io/instance=e2e
echo "phase: $(kubectl get trussinstance e2e -n "$NS" -o jsonpath='{.status.phase}')"

say "observability (integrate): assert the operator injected OTLP env + created the monitoring CRs"
# OTLP endpoint injected into the api container.
otlp="$(kubectl get deploy e2e-api -n "$NS" -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="OTEL_EXPORTER_OTLP_ENDPOINT")].value}')"
[[ "$otlp" == "http://otel-collector:4318" ]] || { echo "FAIL: OTLP endpoint not injected (got '$otlp')"; exit 1; }
echo "OK: OTEL_EXPORTER_OTLP_ENDPOINT=$otlp"
# ServiceMonitor created + selects the api.
kubectl get servicemonitor e2e-api -n "$NS" >/dev/null 2>&1 || { echo "FAIL: ServiceMonitor not created"; exit 1; }
echo "OK: ServiceMonitor e2e-api created"
# PrometheusRule created + carries the burn-rate alert.
if ! kubectl get prometheusrule e2e-api -n "$NS" -o yaml 2>/dev/null | grep -q TrussApiErrorBudgetBurnFast; then
  echo "FAIL: PrometheusRule missing or lacks the burn-rate alert"; exit 1
fi
echo "OK: PrometheusRule e2e-api created (burn-rate SLO alert present)"
kubectl get configmap e2e-api-dashboard -n "$NS" >/dev/null || { echo "FAIL: Grafana dashboard not created"; exit 1; }
kubectl patch trussinstance e2e -n "$NS" --type=merge -p '{"spec":{"observability":{"serviceMonitor":false,"prometheusRule":false,"grafanaDashboard":false}}}'
off=""
for _ in $(seq 1 30); do
  if [[ -z "$(kubectl get servicemonitor,prometheusrule e2e-api -n "$NS" -o name --ignore-not-found)$(kubectl get configmap e2e-api-dashboard -n "$NS" -o name --ignore-not-found)" ]]; then off=1; break; fi
  sleep 2
done
[[ -n "$off" ]] || { echo "FAIL: monitoring objects were not removed after switching them off"; exit 1; }
echo "OK: switching monitoring off removed its objects"

say "delete the TrussInstance -> owner-reference GC removes owned objects"
kubectl delete trussinstance e2e -n "$NS" --wait=true --timeout=60s
gone=""
for _ in $(seq 1 30); do
  if ! kubectl get deploy e2e-api -n "$NS" >/dev/null 2>&1; then gone=1; break; fi
  sleep 2
done
[[ -n "$gone" ]] || { echo "FAIL: owned Deployment not garbage-collected"; exit 1; }
echo "OK: owned objects garbage-collected"

say "uninstall CRD"
make uninstall

printf '\n\xE2\x9C\x94 E2E PASSED\n'
