#!/usr/bin/env bash
# Failover drill on a throwaway 4-node kind cluster. Counts confirmed writes that go missing.
#   drill-failover.sh up                 create the cluster and install CloudNativePG
#   drill-failover.sh crash <async|quorum>    replicas fall behind, then the primary dies
#   drill-failover.sh isolate <async|quorum>  the primary's node loses its network
#   drill-failover.sh operator           check the Truss operator: settings, failover, switchover
#   drill-failover.sh down               delete the cluster
set -euo pipefail
trap 'echo "stopped at line $LINENO: $BASH_COMMAND"' ERR
CLUSTER="${CLUSTER:-truss-drill}"
CNPG_VERSION="${CNPG_VERSION:-1.31.0}"
# The image the operator uses for new clusters.
PG_IMAGE="${PG_IMAGE:-$(sed -n 's/^const managedPGImage = "\(.*\)"/\1/p' internal/controller/managed.go)}"
cd "$(dirname "$0")/.."
export KUBECONFIG="${TMPDIR:-/tmp}/$CLUSTER.kubeconfig"
say() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }
now() { python3 -c 'import time; print(f"{time.time():.1f}")'; }
status() { kubectl get cluster pg -o jsonpath="{.status.$1}"; }
sql() { kubectl exec "$1" -c postgres -- psql -qAtX -d app -c "$2"; }

up() {
  kind create cluster --name "$CLUSTER" --wait 120s --config - <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes: [{ role: control-plane }, { role: worker }, { role: worker }, { role: worker }]
EOF
  kubectl apply --server-side -f "https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v$CNPG_VERSION/cnpg-$CNPG_VERSION.yaml" >/dev/null
  # Load each image once instead of once per node.
  local img; for img in "$PG_IMAGE" "ghcr.io/cloudnative-pg/cloudnative-pg:$CNPG_VERSION"; do
    docker pull -q "$img" >/dev/null; docker save "$img" -o "$KUBECONFIG.tar"
    kind load image-archive "$KUBECONFIG.tar" --name "$CLUSTER" >/dev/null 2>&1 || true
  done; rm -f "$KUBECONFIG.tar"
  # Keep the CloudNativePG operator off the nodes the drill cuts off.
  kubectl -n cnpg-system patch deploy cnpg-controller-manager --type=merge -p '{"spec":{"template":{"spec":{"nodeSelector":{"node-role.kubernetes.io/control-plane":""},"tolerations":[{"operator":"Exists"}]}}}}' >/dev/null
  kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager --timeout=240s
}

database() {
  local sync=""
  [[ "$1" == quorum ]] && sync='synchronous: { method: any, number: 1, dataDurability: required, failoverQuorum: true }'
  kubectl delete cluster pg --ignore-not-found --wait >/dev/null
  kubectl delete pod -l app=writer --ignore-not-found --grace-period=0 --force >/dev/null 2>&1
  kubectl wait --for=delete pod -l cnpg.io/cluster=pg --timeout=120s >/dev/null 2>&1 || true
  local try; for try in $(seq 1 20); do
    kubectl apply -f - >/dev/null 2>&1 <<EOF && break
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: pg }
spec:
  instances: 3
  imageName: $PG_IMAGE
  storage: { size: 1Gi }
  affinity: { podAntiAffinityType: required, topologyKey: kubernetes.io/hostname }
  postgresql: { parameters: { shared_buffers: 32MB }, $sync }
EOF
    sleep 3
  done
  kubectl wait --for=jsonpath='{.status.readyInstances}'=3 cluster/pg --timeout=400s >/dev/null
  sleep 5
  PRIMARY="$(status currentPrimary)"
  sql "$PRIMARY" "create table w(id text primary key); alter table w owner to app" >/dev/null
}

# writer <name> <host> <node>: inserts as fast as it can and logs only what the server confirmed.
writer() {
  kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: { name: $1, labels: { app: writer } }
spec:
  nodeName: $3
  terminationGracePeriodSeconds: 0
  tolerations: [{ operator: Exists }]
  securityContext: { runAsUser: 0 }
  containers:
    - name: w
      image: $(kubectl get cluster pg -o jsonpath='{.status.image}')
      env:
        - { name: PGPASSWORD, valueFrom: { secretKeyRef: { name: pg-app, key: password } } }
        - { name: PGCONNECT_TIMEOUT, value: "2" }
      volumeMounts: [{ name: log, mountPath: /log }]
      command: [bash, -c]
      args:
        - |
          i=0; while true; do i=\$((i+1)); id=$1-\$i
          if timeout 3 psql -qAtX "host=$2 user=app dbname=app" -c "insert into w values ('\$id')" 2>/dev/null; then echo "\${EPOCHREALTIME} \$id" >> /log/$1; fi
          sleep 0.05; done
  volumes: [{ name: log, hostPath: { path: /var/drill, type: DirectoryOrCreate } }]
EOF
  kubectl wait --for=condition=Ready "pod/$1" --timeout=60s >/dev/null
}
node_of() { kubectl get pod "$1" -o jsonpath='{.spec.nodeName}'; }
wait_new_primary() {
  local i; for i in $(seq 1 240); do
    [[ "$(status currentPrimary)" != "$PRIMARY" ]] && return 0; sleep 0.5
  done; echo "no new primary after 2 minutes"; return 1
}
# Compare the confirmed writes with what the new primary holds.
verdict() {
  local new all; new="$(status currentPrimary)"
  sort -n "$1" -o "$1"
  sql "$new" "select id from w" | sort > "$1.db"
  awk '{print $2}' "$1" | sort > "$1.ids"
  all="$(wc -l < "$1.ids" | tr -d ' ')"
  echo "RESULT $MODE $KIND: confirmed=$all lost=$(comm -23 "$1.ids" "$1.db" | wc -l | tr -d ' ') old=$PRIMARY new=$new timeline=$(status timelineID)"
  awk '{ if (p && $1-p>g) g=$1-p; p=$1 } END { printf "RESULT longest pause in confirmed writes: %.1fs\n", g }' "$1"
}

crash() {
  say "$MODE: replicas stop receiving, then the primary is killed"
  database "$MODE"
  local pnode other; pnode="$(node_of "$PRIMARY")"
  for n in $(kubectl get node -o name | grep worker | cut -d/ -f2); do docker exec "$n" rm -rf /var/drill; done
  other="$(kubectl get node -o name | grep worker | cut -d/ -f2 | grep -vx "$pnode" | head -1)"
  writer app pg-rw "$other"; sleep 6
  local ip; for ip in $(kubectl get pod -l cnpg.io/cluster=pg -o jsonpath='{range .items[*]}{.metadata.name} {.status.podIP}{"\n"}{end}' | grep -v "^$PRIMARY " | cut -d' ' -f2); do
    docker exec "$pnode" iptables -I FORWARD -s "$ip" -p tcp --dport 5432 -j DROP
    docker exec "$pnode" iptables -I FORWARD -d "$ip" -p tcp --sport 5432 -j DROP
  done
  sleep 6
  kubectl delete pod "$PRIMARY" --grace-period=0 --force >/dev/null 2>&1
  local outcome=ok; wait_new_primary || outcome=none
  docker exec "$pnode" iptables-save | grep -E 'port 5432 -j DROP' | sed 's/^-A/-D/' | while read -r rule; do docker exec "$pnode" iptables $rule </dev/null; done
  [[ "$outcome" == ok ]] || wait_new_primary || true
  sleep 10
  docker exec "$other" cat /var/drill/app > "$OUT"
  verdict "$OUT"
}

isolate() {
  say "$MODE: the primary's node loses its network while a client on it keeps writing"
  database "$MODE"
  local pnode other ip t0; pnode="$(node_of "$PRIMARY")"
  for n in $(kubectl get node -o name | grep worker | cut -d/ -f2); do docker exec "$n" rm -rf /var/drill; done
  other="$(kubectl get node -o name | grep worker | cut -d/ -f2 | grep -vx "$pnode" | head -1)"
  ip="$(kubectl get pod "$PRIMARY" -o jsonpath='{.status.podIP}')"
  writer app pg-rw "$other"; writer near "$ip" "$pnode"; sleep 6
  t0="$(now)"
  # Drop everything on the node's network card; the pods on it can still talk to each other.
  docker exec "$pnode" sh -c 'iptables -I INPUT -i eth0 -j DROP; iptables -I OUTPUT -o eth0 -j DROP; iptables -I FORWARD -i eth0 -j DROP; iptables -I FORWARD -o eth0 -j DROP'
  wait_new_primary || true
  echo "new primary recorded after $(python3 -c "print(round($(now)-$t0,1))")s"
  sleep 12
  docker exec "$pnode" sh -c 'iptables -D INPUT -i eth0 -j DROP; iptables -D OUTPUT -o eth0 -j DROP; iptables -D FORWARD -i eth0 -j DROP; iptables -D FORWARD -o eth0 -j DROP'
  docker exec "$pnode" cat /var/drill/near > "$OUT.near"; docker exec "$other" cat /var/drill/app > "$OUT.app"
  python3 - "$t0" "$OUT.near" "$OUT.app" <<'P'
import sys
t0 = float(sys.argv[1]); read = lambda p: [float(l.split()[0]) for l in open(p)]
near = [t for t in read(sys.argv[2]) if t > t0]; app = [t for t in read(sys.argv[3]) if t > t0 + 1]
last = max(near, default=t0) - t0
first = min(app, default=float("nan")) - t0
print(f"RESULT old primary confirmed {len(near)} writes after the cut, the last at {last:.1f}s")
print(f"RESULT new primary confirmed its first write at {first:.1f}s, overlap {'YES' if last > first else 'none'}")
P
  cat "$OUT.near" "$OUT.app" > "$OUT"; verdict "$OUT"
}

# The Truss operator against the real CloudNativePG: safe settings, a failover and a switchover reported.
operator() {
  local v=9.9.9-drill mgr n=default; check() { if [[ "$2" == "$3" ]]; then echo "OK: $1 ($2)"; else echo "FAIL: $1: got '$2', want '$3'"; FAILED=1; fi; }
  FAILED=0
  say "operator: provision, fail over, switch over"
  kubectl delete cluster pg --ignore-not-found >/dev/null; kubectl delete pod -l app=writer --ignore-not-found --force >/dev/null 2>&1
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$v" ../apps/api >/dev/null
  kind load docker-image "ghcr.io/binarysquadd/truss-api:$v" --name "$CLUSTER" >/dev/null 2>&1
  make build install >/dev/null
  kubectl patch crd trussinstances.apps.truss.binarysquad.org --type=json -p '[{"op":"replace","path":"/spec/conversion","value":{"strategy":"None"}}]' >/dev/null
  ENABLE_WEBHOOKS=false ./bin/manager --metrics-bind-address=127.0.0.1:18443 --metrics-secure=false --health-probe-bind-address=:18081 > "$KUBECONFIG.mgr.log" 2>&1 & mgr=$!
  trap "kill $mgr 2>/dev/null" EXIT
  kubectl apply -f - >/dev/null <<EOF
apiVersion: apps.truss.binarysquad.org/v1alpha1
kind: TrussInstance
metadata: { name: d }
spec:
  version: "$v"
  scaling: { profile: medium }
  dependencies: { postgres: { mode: managed } }
EOF
  kubectl wait --for=condition=DatabaseRedundant trussinstance/d --timeout=240s >/dev/null
  get() { kubectl get trussinstance d -o jsonpath="{.status.$1}"; }
  local p1; p1="$(get database.primary)"
  check "quorum failover is on" "$(kubectl get cluster d-pg -o jsonpath='{.spec.postgresql.synchronous.failoverQuorum}')" true
  check "pinned image" "$(kubectl get cluster d-pg -o jsonpath='{.spec.imageName}')" "$PG_IMAGE"
  check "app role can create databases" "$(kubectl exec "$p1" -c postgres -- psql -qAtXc "select rolcreatedb and rolcreaterole from pg_roles where rolname='truss'")" t
  kubectl exec "$p1" -c postgres -- psql -qAtXc 'create database probe owner truss' >/dev/null
  check "new databases have pgvector" "$(kubectl exec "$p1" -c postgres -- psql -qAtX -d probe -c "select extname from pg_extension where extname='vector'")" vector
  kubectl wait --for=create deploy/d-api --timeout=120s >/dev/null

  kubectl delete pod "$p1" --grace-period=0 --force >/dev/null 2>&1
  # While an instance is missing the operator must still repair what it owns.
  kubectl delete service d-api >/dev/null
  local i; for i in $(seq 1 60); do [[ "$(get database.primary)" != "$p1" ]] && break; sleep 1; done
  check "failover recorded" "$(get database.lastChange.kind) from $(get database.lastChange.from)" "Failover from $p1"
  for i in $(seq 1 20); do kubectl get service d-api >/dev/null 2>&1 && break; sleep 1; done
  check "service repaired" "$(kubectl get service d-api -o jsonpath='{.metadata.name}')" d-api
  echo "database now: $(get database)"
  kubectl wait --for=condition=DatabaseRedundant trussinstance/d --timeout=120s >/dev/null
  for i in $(seq 1 30); do [[ "$(kubectl get cluster d-pg -o jsonpath='{.status.phase}')" == *healthy* ]] && break; sleep 2; done

  # The same change that "kubectl cnpg promote" makes.
  local p2 target; p2="$(get database.primary)"; target="$(kubectl get pod -l cnpg.io/cluster=d-pg,cnpg.io/instanceRole=replica -o jsonpath='{.items[0].metadata.name}')"
  kubectl patch cluster d-pg --subresource=status --type=merge -p "{\"status\":{\"targetPrimary\":\"$target\",\"targetPrimaryTimestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"phase\":\"Switchover in progress\",\"phaseReason\":\"drill\"}}" >/dev/null
  for i in $(seq 1 60); do [[ "$(get database.primary)" == "$target" ]] && break; sleep 1; done
  check "switchover recorded" "$(get database.lastChange.kind) to $(get database.lastChange.to)" "Switchover to $target"
  echo "timeline: $(get database.timeline), phase: $(get phase)"
  kubectl get events --field-selector involvedObject.kind=TrussInstance -o custom-columns=T:.type,R:.reason,M:.message --no-headers | grep Database || { echo "FAIL: no events"; FAILED=1; }
  curl -s 127.0.0.1:18443/metrics | grep '^truss_operator_database' || { echo "FAIL: no metrics"; FAILED=1; }
  kubectl delete trussinstance d --timeout=60s >/dev/null
  [[ "$FAILED" == 0 ]] && echo "OPERATOR DRILL PASSED"
}

KIND="${1:-}"; MODE="${2:-quorum}"; OUT="${TMPDIR:-/tmp}/drill-$KIND-$MODE"
case "$KIND" in
  up) up ;;
  crash|isolate|operator) "$KIND" ;;
  down) kind delete cluster --name "$CLUSTER"; rm -f "$KUBECONFIG" ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
