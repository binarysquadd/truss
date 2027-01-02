#!/usr/bin/env bash
# Installs, upgrades, scales, exposes and reinstalls the Helm chart on a kind cluster of its own, with real data.
# hack/e2e-helm-kind.sh covers the observability backends.
#
#   hack/e2e-helm-install-kind.sh [fresh] [replicas] [reinstall] [address] [upgrade]     default: all
#
# CLUSTER      kind cluster to create and delete             truss-e2e-helm
# FROM         published release to upgrade from             0.5.0
# TAG          image tag for this checkout                   e2e-install
# SKIP_BUILD   1 = the images with that tag already exist
# KEEP         1 = leave the cluster running at the end
# E2E_KUBECONFIG  where to write the cluster's kubeconfig    a temporary file. Yours is never used.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"; cd "$here"
CLUSTER="${CLUSTER:-truss-e2e-helm}" FROM="${FROM:-0.5.0}" TAG="${TAG:-e2e-install}" PARTS="${*:-fresh replicas reinstall address upgrade}"
NS=truss PORT=13600 HOST=truss.example.test
work="$(mktemp -d)"
export KUBECONFIG="${E2E_KUBECONFIG:-$work/kubeconfig}"
failed=0

say() { printf '\n== %s ==\n' "$*"; }
bad() { failed=1; echo "FAIL  $*"; }
ok() { echo "ok    $*"; }
k() { kubectl --context "kind-$CLUSTER" -n "$NS" "$@"; }
h() { helm --kube-context "kind-$CLUSTER" -n "$NS" "$@"; }
part() { case " $PARTS " in *" $1 "*) ;; *) return 1 ;; esac; }
cleanup() { if [ -z "${KEEP:-}" ]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; rm -rf "$work"; else echo "kept: $work"; fi; }
trap cleanup EXIT

if [ -z "${SKIP_BUILD:-}" ]; then
  say "build the images from this checkout"
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$TAG" -f apps/api/Dockerfile apps/api
  docker build -q -t "ghcr.io/binarysquadd/truss-dashboard:$TAG" -f selfhosted/Dockerfile.dashboard .
  docker build -q -t "ghcr.io/binarysquadd/truss-mcp:$TAG" -f apps/mcp/Dockerfile apps/mcp
fi

say "create the kind cluster $CLUSTER"
cat >"$work/kind.yaml" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - { containerPort: 30080, hostPort: $PORT, listenAddress: 127.0.0.1 }
      - { containerPort: 30044, hostPort: $((PORT + 1)), listenAddress: 127.0.0.1 }
      - { containerPort: 30065, hostPort: $((PORT + 2)), listenAddress: 127.0.0.1 }
      - { containerPort: 30081, hostPort: $((PORT + 3)), listenAddress: 127.0.0.1 }
      - { containerPort: 30082, hostPort: $((PORT + 4)), listenAddress: 127.0.0.1 }
      - { containerPort: 30443, hostPort: $((PORT + 5)), listenAddress: 127.0.0.1 }
YAML
kind create cluster --name "$CLUSTER" --config "$work/kind.yaml" --wait 180s -q
case "$(uname -m)" in arm64 | aarch64) platform=linux/arm64 ;; *) platform=linux/amd64 ;; esac
# load <platform> <image>: copies an image this machine already has. The cluster pulls the others itself.
load() {
  docker save --platform "$1" "$2" -o "$work/image.tar" 2>/dev/null || return 0
  kind load image-archive "$work/image.tar" --name "$CLUSTER" >/dev/null 2>&1 || echo "note  $2 was not copied"
  rm -f "$work/image.tar"
}
for image in truss-api truss-dashboard truss-mcp; do load "$platform" "ghcr.io/binarysquadd/$image:$TAG"; done
for image in $(sed -n -E 's/^  (postgres|kratos|keto|hydra|oathkeeper|rustfs|flagd|valkey): ([^ ]+:[^ ]+)$/\2/p' charts/truss/values.yaml) busybox:1.36; do load "$platform" "$image"; done

# This checkout's chart, with the images that were just built.
new=(--set "images.api.tag=$TAG" --set "images.dashboard.tag=$TAG" --set "images.mcp.tag=$TAG")
address=(--set "publicUrl=http://localhost:$PORT" --set "corsAllowedOrigins=http://localhost:$PORT")

# Fixed ports on this machine, in place of the documented port-forward, which ends when a pod does.
expose() {
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: e2e-dashboard }
spec: { type: NodePort, selector: { app: truss-dashboard }, ports: [{ port: 8080, nodePort: 30080 }] }
---
apiVersion: v1
kind: Service
metadata: { name: e2e-hydra }
spec: { type: NodePort, selector: { app: truss-hydra }, ports: [{ port: 4444, nodePort: 30044 }] }
---
apiVersion: v1
kind: Service
metadata: { name: e2e-mcp }
spec: { type: NodePort, selector: { app: truss-mcp }, ports: [{ port: 8765, nodePort: 30065 }] }
YAML
}
ready() {
  local d
  for d in $(k get deploy -o name); do k rollout status "$d" --timeout=420s >/dev/null || { bad "$d is not ready"; k get pods; k describe "$d" | tail -15; k logs "$d" --all-containers --tail=30 || true; exit 1; }; done
}
password() { k get secret truss-secrets -o jsonpath='{.data.bootstrap-admin-password}' | base64 -d; }
# drive <seed|check|sessions|replicas> [settings]
drive() {
  local what="$1"; shift
  env BASE="http://localhost:$PORT" OAUTH="http://localhost:$((PORT + 1))" STATE="$work/state.json" "$@" node hack/e2e/truss.mjs "$what" && return
  bad "$what"
  if [ "$what" = seed ]; then exit 1; fi
}
# No container may have restarted, and the API may not have logged an error.
inspect() {
  local since="${1:-}" pod restarts
  restarts="$(k get pods -o jsonpath='{range .items[*]}{range .status.containerStatuses[*]}{.name}{" "}{.restartCount}{" "}{.lastState.terminated.reason}{"\n"}{end}{end}' | awk '$2 > 0')"
  # A migration Job tries again until the Job that creates its schema is done.
  if grep -qE '^(migrate|init) ' <<<"$restarts"; then echo "note  Jobs that tried again: $(grep -E '^(migrate|init) ' <<<"$restarts" | tr '\n' ' ')"; restarts="$(grep -vE '^(migrate|init) ' <<<"$restarts" || true)"; fi
  [ -z "$restarts" ] && ok "no restarts" || bad "restarted (container, times, reason): $restarts"
  for pod in $(k get pods -l app=truss-api -o name); do k logs "$pod" -c truss-api ${since:+--since-time "$since"}; done >"$work/api.log" 2>&1
  if grep -E '"level":(50|60)|"level":"(error|fatal)"|UnhandledPromise|TypeError|ReferenceError' "$work/api.log" >"$work/errors"; then
    bad "the API logged $(wc -l <"$work/errors" | tr -d ' ') error(s):"; cut -c1-400 "$work/errors" | sort | uniq -c | head -20
  else ok "no errors in the API log"; fi
}
# old_release <name>: every check on the published release. Its own bugs are not failures of this checkout.
old_release() {
  env BASE="http://localhost:$PORT" OAUTH="http://localhost:$((PORT + 1))" STATE="$work/state.json" SIGNUP=open MCP="" AGENTS=old REALTIME="$FROM" USE_INVITE=no \
    node hack/e2e/truss.mjs check | sed "s/^FAIL /known bug or regression in $FROM: /" | tee "$work/$1.out" || true
  grep -qE "^All steps passed|step\(s\) failed" "$work/$1.out" || bad "the check of $FROM did not finish"
  sed -n "s/^known bug or regression in $FROM: *\([^:]*\):.*/\1/p" "$work/$1.out" | sort >"$work/$1.bugs"
}
new_namespace() {
  kubectl --context "kind-$CLUSTER" delete namespace "$NS" --ignore-not-found --wait >/dev/null
  rm -f "$work/state.json"
}

if part fresh || part replicas || part reinstall; then
  say "fresh install with the documented command"
  h install truss charts/truss --create-namespace --set allowSignup=false "${address[@]}" "${new[@]}" >/dev/null
  expose; ready
  drive seed SIGNUP=closed ADMIN_PASSWORD="$(password)"
  drive check SIGNUP=closed AGENTS=on
  drive check SIGNUP=closed AGENTS=on MCP="http://localhost:$((PORT + 2))/mcp"
  k logs deploy/truss-api | grep -q "$(password)" && bad "the admin password is in the log" || ok "the admin password is not in the log"
  inspect
fi

if part replicas; then
  say "sign-up open, and two API servers"
  h upgrade truss charts/truss "${address[@]}" "${new[@]}" >/dev/null
  k scale deploy/truss-api --replicas=2 >/dev/null; ready
  i=0
  for pod in $(k get pods -l app=truss-api --field-selector=status.phase=Running -o jsonpath='{range .items[?(@.metadata.deletionTimestamp=="")]}{.metadata.name}{"\n"}{end}{range .items[*]}{.metadata.name}{"\n"}{end}' | sort -u); do
    i=$((i + 1)); k label pod "$pod" "e2e=api-$i" --overwrite >/dev/null
    k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: e2e-api-$i }
spec: { type: NodePort, selector: { e2e: api-$i }, ports: [{ port: 8787, nodePort: $((30080 + i)) }] }
YAML
  done
  [ "$i" = 2 ] && ok "two API servers are running" || bad "$i API servers are running, not 2"
  sleep 3
  drive replicas BASE="http://localhost:$((PORT + 3))" BASE2="http://localhost:$((PORT + 4))" SIGNUP=open
  drive check SIGNUP=open AGENTS=on
  say "the same after both have restarted"
  k rollout restart deploy/truss-api >/dev/null; ready
  drive check SIGNUP=open AGENTS=on
  inspect
fi

if part reinstall; then
  say "uninstall, then install again with the same command"
  h uninstall truss --wait >/dev/null
  echo "      kept: $(k get pvc,secret -o name | grep -v helm.release | tr '\n' ' ')"
  h install truss charts/truss --set allowSignup=false "${address[@]}" "${new[@]}" >/dev/null
  ready
  drive check SIGNUP=closed AGENTS=on
  inspect
fi

if part address; then
  say "a public https address behind an Ingress"
  new_namespace
  url="https://$HOST:$((PORT + 5))"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$HOST" -addext "subjectAltName=DNS:$HOST" -keyout "$work/tls.key" -out "$work/tls.crt" 2>/dev/null
  h install truss charts/truss --create-namespace --set "publicUrl=$url" --set "corsAllowedOrigins=$url" "${new[@]}" >/dev/null
  expose
  k create secret tls e2e-tls --cert="$work/tls.crt" --key="$work/tls.key" >/dev/null
  k apply -f hack/e2e/ingress.yaml >/dev/null
  ready
  drive seed BASE="$url" RESOLVE="$HOST=127.0.0.1" NODE_EXTRA_CA_CERTS="$work/tls.crt" ADMIN_PASSWORD="$(password)"
  drive check BASE="$url" RESOLVE="$HOST=127.0.0.1" NODE_EXTRA_CA_CERTS="$work/tls.crt" SIGNUP=open AGENTS=on
  # http is only allowed on localhost, so agents must not be offered to sign in there.
  say "a public http address turns AI agent sign-in off, and keys keep working"
  h upgrade truss charts/truss --set "publicUrl=http://$HOST:$PORT" --set "corsAllowedOrigins=http://$HOST:$PORT" "${new[@]}" >/dev/null
  ready
  drive check BASE="http://$HOST:$PORT" RESOLVE="$HOST=127.0.0.1" SIGNUP=open AGENTS=off
  inspect
  kubectl --context "kind-$CLUSTER" delete clusterrole,clusterrolebinding,ingressclass e2e-traefik --ignore-not-found >/dev/null
fi

if part upgrade; then
  say "install the published $FROM"
  new_namespace
  # The published images are amd64 only, also on ARM machines.
  for image in truss-api truss-dashboard truss-mcp; do
    docker image inspect "ghcr.io/binarysquadd/$image:$FROM" >/dev/null 2>&1 || docker pull -q --platform linux/amd64 "ghcr.io/binarysquadd/$image:$FROM"
    load linux/amd64 "ghcr.io/binarysquadd/$image:$FROM"
  done
  old_install() {
    h install truss oci://ghcr.io/binarysquadd/charts/truss --version "$FROM" --create-namespace "${address[@]}" >/dev/null 2>&1
    expose; ready
    old=""
    for _ in $(seq 40); do
      old="$(k logs deploy/truss-api 2>/dev/null | grep "Default admin" | sed -n 's/.*"password":"\([^"]*\)".*/\1/p' | tail -1 || true)"
      [ -n "$old" ] && break; sleep 3
    done
    [ -n "$old" ] || { echo "no admin password in the $FROM log"; k logs deploy/truss-api --tail=40; exit 1; }
  }
  old_install
  # In 0.5.0 the first requests of a new account could stop each other from making its workspace. Later releases cannot.
  if ! (drive seed ADMIN_PASSWORD="$old" SIGNUP=open); then
    echo "note  $FROM did not make the first workspace, so it is installed again"; k logs deploy/truss-api --tail=300 | grep -i "provision" | tail -5 || true
    new_namespace; old_install; drive seed ADMIN_PASSWORD="$old" SIGNUP=open
  fi
  say "what already does not work in $FROM"
  old_release before

  say "helm upgrade to this checkout"
  h upgrade truss charts/truss "${address[@]}" "${new[@]}" >/dev/null; ready
  drive check SIGNUP=open AGENTS=on
  [ -z "$(password)" ] && ok "no admin password is invented for an install that has its admin" || bad "the Secret holds an admin password that opens nothing"
  inspect

  say "helm rollback to $FROM"
  h rollback truss 1 >/dev/null; ready
  old_release after
  worse="$(comm -13 "$work/before.bugs" "$work/after.bugs")"
  [ -z "$worse" ] && ok "everything that worked in $FROM works again" || bad "worked in $FROM before the upgrade, and not after going back: $worse"

  say "helm upgrade --reuse-values"
  # The values of the old chart have no entry for settings that are new.
  h upgrade truss charts/truss --reuse-values "${new[@]}" >/dev/null; ready
  drive check SIGNUP=open AGENTS=on
  inspect

  say "end every session, as documented"
  k exec truss-postgres-0 -- psql -U truss -qc 'UPDATE sessions SET active = false' && sleep 31 # sessions are remembered for 30 seconds
  node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1])); fetch(process.argv[2] + "/api/orgs", { headers: { cookie: "truss_session=" + s.adminCookies.truss_session } }).then((r) => process.exit(r.status === 401 ? 0 : 1))' "$work/state.json" "http://localhost:$PORT" \
    && ok "an old session is refused" || bad "an old session still works"
fi

[ "$failed" = 0 ] || { printf '\nHELM INSTALL TESTS FAILED\n'; exit 1; }
printf '\nHELM INSTALL TESTS PASSED (%s)\n' "$PARTS"
