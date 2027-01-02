#!/usr/bin/env bash
# Installs the operator from its install.yaml on a kind cluster of its own, with managed Postgres, storage, cache and
# flags, then changes settings, upgrades a published release that holds data, and deletes the instance.
# operator/hack/e2e-kind.sh covers admission and monitoring objects.
#
#   operator/hack/e2e-install-kind.sh [fresh] [upgrade]     default: both
#
# CLUSTER         kind cluster to create and delete          truss-e2e-operator
# FROM            published release to upgrade from          0.5.0
# TAG             image tag for this checkout                e2e-install
# SKIP_BUILD      1 = the images with that tag already exist
# KEEP            1 = leave the cluster running at the end
# E2E_KUBECONFIG  where to write the cluster's kubeconfig    a temporary file. Yours is never used.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$here"
CLUSTER="${CLUSTER:-truss-e2e-operator}" FROM="${FROM:-0.5.0}" TAG="${TAG:-e2e-install}" PARTS="${*:-fresh upgrade}"
CERT_MANAGER="${CERT_MANAGER:-v1.17.2}" CNPG="${CNPG:-1.27.1}"
NS=truss PORT=13700 PASSWORD=First-sign-in-5521
work="$(mktemp -d)"
export KUBECONFIG="${E2E_KUBECONFIG:-$work/kubeconfig}"
failed=0

say() { printf '\n== %s ==\n' "$*"; }
bad() { failed=1; echo "FAIL  $*"; }
ok() { echo "ok    $*"; }
c() { kubectl --context "kind-$CLUSTER" "$@"; }
k() { c -n "$NS" "$@"; }
part() { case " $PARTS " in *" $1 "*) ;; *) return 1 ;; esac; }
cleanup() { if [ -z "${KEEP:-}" ]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; rm -rf "$work"; else echo "kept: $work"; fi; }
trap cleanup EXIT
images=(truss-api truss-dashboard truss-mcp truss-operator)

if [ -z "${SKIP_BUILD:-}" ]; then
  say "build the images from this checkout"
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$TAG" -f apps/api/Dockerfile apps/api
  docker build -q -t "ghcr.io/binarysquadd/truss-dashboard:$TAG" -f selfhosted/Dockerfile.dashboard .
  docker build -q -t "ghcr.io/binarysquadd/truss-mcp:$TAG" -f apps/mcp/Dockerfile apps/mcp
  docker build -q -t "ghcr.io/binarysquadd/truss-operator:$TAG" operator
fi

say "create the kind cluster $CLUSTER, with cert-manager and CloudNativePG"
cat >"$work/kind.yaml" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - { containerPort: 30080, hostPort: $PORT, listenAddress: 127.0.0.1 }
      - { containerPort: 30065, hostPort: $((PORT + 1)), listenAddress: 127.0.0.1 }
YAML
kind create cluster --name "$CLUSTER" --config "$work/kind.yaml" --wait 180s -q
case "$(uname -m)" in arm64 | aarch64) platform=linux/arm64 ;; *) platform=linux/amd64 ;; esac
# load <platform> <image>: copies an image this machine already has. The cluster pulls the others itself.
load() {
  docker save --platform "$1" "$2" -o "$work/image.tar" 2>/dev/null || return 0
  kind load image-archive "$work/image.tar" --name "$CLUSTER" >/dev/null 2>&1 || echo "note  $2 was not copied"
  rm -f "$work/image.tar"
}
for image in "${images[@]}"; do load "$platform" "ghcr.io/binarysquadd/$image:$TAG"; done
for image in postgres:16-alpine oryd/kratos:v1.2.0 rustfs/rustfs:1.0.3 valkey/valkey:8-alpine ghcr.io/open-feature/flagd:v0.11.1 ghcr.io/cloudnative-pg/postgresql:18-standard-trixie; do load "$platform" "$image"; done
c apply -f "https://github.com/cert-manager/cert-manager/releases/download/$CERT_MANAGER/cert-manager.yaml" >/dev/null
c apply --server-side -f "https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v$CNPG/cnpg-$CNPG.yaml" >/dev/null
for d in cert-manager cert-manager-webhook cert-manager-cainjector; do c -n cert-manager rollout status "deploy/$d" --timeout=300s >/dev/null; done
c -n cnpg-system rollout status deploy/cnpg-controller-manager --timeout=300s >/dev/null

# install.yaml as the release workflow makes it.
sed "s#image: controller:latest#image: ghcr.io/binarysquadd/truss-operator:$TAG#" <(kubectl kustomize operator/config/default) >"$work/install.yaml"
grep -q "truss-operator:$TAG" "$work/install.yaml" || { echo "install.yaml has no operator image to replace"; exit 1; }

operator_ready() {
  local ns; ns="$(c get deploy -A -l control-plane=controller-manager,app.kubernetes.io/name=operator -o jsonpath='{.items[0].metadata.namespace}')"
  c -n "$ns" rollout status "$(c -n "$ns" get deploy -o name | head -1)" --timeout=300s >/dev/null
  echo "$ns" >"$work/operator-ns"
}
# apply_yaml: the admission webhook needs a moment after the operator's pods are ready.
apply_yaml() { local f="$work/apply.yaml" i; cat >"$f"; for i in $(seq 30); do k apply -f "$f" >/dev/null 2>"$work/apply.err" && return; sleep 2; done; cat "$work/apply.err"; exit 1; }
# Sign-in is a service you provide: the chart's Kratos with a small Postgres of its own.
prepare_namespace() {
  c create namespace "$NS" >/dev/null
  helm template truss charts/truss -s templates/secret.yaml -s templates/postgres.yaml -s templates/kratos.yaml --set "publicUrl=http://localhost:$PORT" | k apply -f - >/dev/null
  k create secret generic truss-first-admin --from-literal="password=$PASSWORD" >/dev/null
  k create secret generic truss-sign-in --from-literal="KRATOS_ADMIN_URL=http://truss-kratos:4434" --from-literal="TRUSS_BOOTSTRAP_ADMIN_PASSWORD=$PASSWORD" >/dev/null
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: e2e-dashboard }
spec: { type: NodePort, selector: { app.kubernetes.io/instance: truss, app.kubernetes.io/component: dashboard }, ports: [{ port: 8080, nodePort: 30080 }] }
---
apiVersion: v1
kind: Service
metadata: { name: e2e-mcp }
spec: { type: NodePort, selector: { app.kubernetes.io/instance: truss, app.kubernetes.io/component: mcp }, ports: [{ port: 8765, nodePort: 30065 }] }
YAML
  k rollout status deploy/truss-kratos --timeout=300s >/dev/null
}
# instance <version>. Up to 0.5.0 the operator mixed up variables when podTemplate added one, so there they come from a Secret.
instance() {
  local sign_in='                - { name: KRATOS_ADMIN_URL, value: "http://truss-kratos:4434" }
                - { name: TRUSS_BOOTSTRAP_ADMIN_PASSWORD, valueFrom: { secretKeyRef: { name: truss-first-admin, key: password } } }'
  [ "$1" = "$TAG" ] || sign_in='              envFrom: [{ secretRef: { name: truss-sign-in } }]'
  apply_yaml <<YAML
apiVersion: apps.truss.binarysquad.org/v1beta1
kind: TrussInstance
metadata: { name: truss, namespace: $NS }
spec:
  version: "$1"
  host: localhost
  scaling: { profile: small }
  components:
    mcp: { enabled: true }
    api:
      podTemplate:
        spec:
          containers:
            - name: api
              env:
                - { name: TRUSS_PUBLIC_URL, value: "http://localhost:$PORT" }
$sign_in
  dependencies:
    postgres: { mode: managed }
    storage: { mode: managed }
    cache: { mode: managed }
    flags: { mode: managed }
    ory: { mode: byo, endpoints: { kratos: "http://truss-kratos:4433" } }
YAML
}
# phase_ready <version>: the instance is Ready and its API runs that version
phase_ready() {
  local phase image
  for _ in $(seq 140); do
    phase="$(k get trussinstance truss -o jsonpath='{.status.phase}' 2>/dev/null || true)"
    image="$(k get deploy truss-api -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)"
    if [ "$phase" = Ready ] && [ "${image##*:}" = "$1" ]; then k rollout status deploy/truss-api --timeout=180s >/dev/null; k rollout status deploy/truss-dashboard --timeout=180s >/dev/null; k rollout status deploy/truss-mcp --timeout=180s >/dev/null; ok "the instance is Ready on $1"; return; fi
    sleep 3
  done
  bad "the instance is $phase with $image, not Ready on $1"
  k get trussinstance truss -o jsonpath='{range .status.conditions[*]}{.type}{"="}{.status}{" "}{.message}{"\n"}{end}'; k get pods; k logs deploy/truss-api --tail=20 || true
  c -n "$(cat "$work/operator-ns")" logs -l control-plane=controller-manager --tail=20; exit 1
}
# drive <seed|check> [settings]
drive() {
  local what="$1"; shift
  env BASE="http://localhost:$PORT" MCP="http://localhost:$((PORT + 1))/mcp" STATE="$work/state.json" SERVICES=storage,cache AGENTS=old SIGNUP=open ADMIN_PASSWORD="$PASSWORD" "$@" node hack/e2e/truss.mjs "$what" && return
  bad "$what"
  if [ "$what" = seed ]; then exit 1; fi
}
inspect() {
  local pod restarts ns; ns="$(cat "$work/operator-ns")"
  for n in "$NS" "$ns"; do
    restarts="$(c -n "$n" get pods -o jsonpath='{range .items[*]}{range .status.containerStatuses[*]}{.name}{" "}{.restartCount}{" "}{.lastState.terminated.reason}{"\n"}{end}{end}' | awk '$2 > 0')"
    # A migration Job tries again until the schema is there.
    if grep -q '^migrate ' <<<"$restarts"; then echo "note  Jobs that tried again: $(grep '^migrate ' <<<"$restarts" | tr '\n' ' ')"; restarts="$(grep -v '^migrate ' <<<"$restarts" || true)"; fi
    [ -z "$restarts" ] && ok "no restarts in $n" || { bad "restarted in $n (container, times, reason): $restarts"; c -n "$n" get pods; for pod in $(c -n "$n" get pods -o name); do c -n "$n" logs "$pod" --all-containers --previous --tail=15 2>/dev/null || true; done; }
  done
  for pod in $(k get pods -l app.kubernetes.io/component=api -o name); do k logs "$pod" -c api; done >"$work/api.log" 2>&1
  if grep -E '"level":(50|60)|"level":"(error|fatal)"|UnhandledPromise|TypeError|ReferenceError' "$work/api.log" >"$work/errors"; then
    bad "the API logged $(wc -l <"$work/errors" | tr -d ' ') error(s):"; cut -c1-400 "$work/errors" | sort | uniq -c | head
  else ok "no errors in the API log"; fi
  c -n "$ns" logs -l control-plane=controller-manager --tail=-1 | grep -iE '\b(ERROR|panic)\b' | grep -v -e 'the object has been modified' -e 'Error initially creating lease lock.*already exists' >"$work/op.errors" || true
  [ -s "$work/op.errors" ] && { bad "the operator logged errors:"; cut -c1-300 "$work/op.errors" | tail -8; } || ok "no errors in the operator log"
}
# gone: everything the instance owned is removed, and nothing else
delete_instance() {
  local left
  k delete trussinstance truss --timeout=120s >/dev/null
  for _ in $(seq 60); do
    left="$(k get deploy,svc,statefulset,cluster.postgresql.cnpg.io,job -l app.kubernetes.io/managed-by=truss-operator -o name; k get cluster.postgresql.cnpg.io,pvc -o name | grep -v data-truss-postgres || true)"
    [ -z "$left" ] && break; sleep 2
  done
  [ -z "$left" ] && ok "everything the instance owned is gone" || bad "left behind: $left"
  k get deploy truss-kratos >/dev/null && ok "services that are not its own are untouched"
}

if part fresh; then
  say "install this checkout's operator and an instance"
  c apply -f "$work/install.yaml" >/dev/null; operator_ready
  prepare_namespace; instance "$TAG"; phase_ready "$TAG"
  drive seed; drive check; inspect

  say "changed settings are applied"
  k patch trussinstance truss --type=merge -p '{"spec":{"components":{"api":{"replicas":2},"mcp":{"enabled":true,"readOnly":true}}}}' >/dev/null
  for _ in $(seq 60); do [ "$(k get deploy truss-api -o jsonpath='{.status.readyReplicas}')" = 2 ] && break; sleep 3; done
  [ "$(k get deploy truss-api -o jsonpath='{.status.readyReplicas}')" = 2 ] && ok "two API servers" || bad "the API was not scaled"
  k rollout status deploy/truss-mcp --timeout=120s >/dev/null
  k get deploy truss-mcp -o jsonpath='{.spec.template.spec.containers[0].env}' | grep -q '"TRUSS_MCP_READ_ONLY","value":"true"' && ok "MCP is read-only" || bad "MCP was not changed"
  k delete deploy truss-dashboard >/dev/null; sleep 5
  k rollout status deploy/truss-dashboard --timeout=120s >/dev/null && ok "a deleted Deployment comes back" || bad "a deleted Deployment did not come back"
  drive check
  k patch trussinstance truss --type=merge -p '{"spec":{"components":{"mcp":{"enabled":false}}}}' >/dev/null
  for _ in $(seq 30); do k get deploy truss-mcp >/dev/null 2>&1 || break; sleep 2; done
  k get deploy truss-mcp >/dev/null 2>&1 && bad "MCP is still there after turning it off" || ok "MCP is removed when turned off"

  say "a migration Job that was cleaned up does not run again"
  k delete job -l app.kubernetes.io/component=migrate >/dev/null; sleep 20
  [ -z "$(k get job -l app.kubernetes.io/component=migrate -o name)" ] && [ "$(k get trussinstance truss -o jsonpath='{.status.phase}')" = Ready ] && ok "still Ready, with no new Job" || bad "the migration ran again"
  inspect

  say "delete the instance"
  delete_instance
  c delete namespace "$NS" --wait >/dev/null; rm -f "$work/state.json"
  c delete -f "$work/install.yaml" --ignore-not-found --wait >/dev/null 2>&1
fi

if part upgrade; then
  say "install the published $FROM operator and an instance"
  # The published images are amd64 only, also on ARM machines.
  for image in "${images[@]}"; do
    docker image inspect "ghcr.io/binarysquadd/$image:$FROM" >/dev/null 2>&1 || docker pull -q --platform linux/amd64 "ghcr.io/binarysquadd/$image:$FROM"
    load linux/amd64 "ghcr.io/binarysquadd/$image:$FROM"
  done
  c apply -f "https://github.com/binarysquadd/truss/releases/download/v$FROM/install.yaml" >/dev/null; operator_ready
  prepare_namespace; instance "$FROM"; phase_ready "$FROM"
  drive seed

  say "upgrade the operator only: the running instance stays as it is"
  before="$(k get pods -l app.kubernetes.io/component=api -o jsonpath='{.items[*].metadata.name}')"
  c apply -f "$work/install.yaml" >/dev/null || bad "the new install.yaml does not apply over the old one"
  operator_ready; sleep 30; phase_ready "$FROM"
  [ "$before" = "$(k get pods -l app.kubernetes.io/component=api -o jsonpath='{.items[*].metadata.name}')" ] && ok "the API did not restart" || echo "note  the API was restarted by the operator upgrade"
  k get trussinstances.v1alpha1.apps.truss.binarysquad.org truss -o jsonpath='{.spec.publicURL}' | grep -q localhost && ok "the instance can be read in both API versions" || bad "v1alpha1 cannot be read"

  say "upgrade the instance"
  k patch trussinstance truss --type=merge -p "{\"spec\":{\"version\":\"$TAG\"}}" >/dev/null
  phase_ready "$TAG"; drive check; inspect

  say "back to $FROM, and up again"
  k patch trussinstance truss --type=merge -p "{\"spec\":{\"version\":\"$FROM\"}}" >/dev/null; phase_ready "$FROM"
  k patch trussinstance truss --type=merge -p "{\"spec\":{\"version\":\"$TAG\"}}" >/dev/null; phase_ready "$TAG"
  drive check; inspect
  say "delete the instance"
  delete_instance
fi

[ "$failed" = 0 ] || { printf '\nOPERATOR INSTALL TESTS FAILED\n'; exit 1; }
printf '\nOPERATOR INSTALL TESTS PASSED (%s)\n' "$PARTS"
