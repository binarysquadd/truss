#!/usr/bin/env bash
# Point-in-time restore drill on a throwaway kind cluster, with an S3 store inside it.
#   drill-pitr.sh up         cluster, CloudNativePG, cert-manager, S3 store and the Truss operator
#   drill-pitr.sh migrate    a database with CloudNativePG's built-in backups moves to the plugin
#   drill-pitr.sh restore    delete every row by accident, then restore to just before
#   drill-pitr.sh faults     impossible targets, and an archive that cannot be reached
#   drill-pitr.sh disaster   lose the database and its instance, then restore from the bucket alone
#   drill-pitr.sh down       delete the cluster
# Run them in this order. Each prints RESULT, OK and FAIL lines.
set -euo pipefail
trap 'echo "stopped at line $LINENO: $BASH_COMMAND"' ERR
CLUSTER="${CLUSTER:-truss-pitr}"
CNPG_VERSION="${CNPG_VERSION:-1.31.0}"
PLUGIN_VERSION="${PLUGIN_VERSION:-0.16.0}"
CERT_MANAGER_VERSION="${CERT_MANAGER_VERSION:-1.22.0}"
# Built-in backups need the barman tools in the image, so a database that has them runs a "system" image.
OLD_PG_IMAGE="${OLD_PG_IMAGE:-ghcr.io/cloudnative-pg/postgresql:18-system-trixie}"
V=9.9.9-drill
cd "$(dirname "$0")/.."
PG_IMAGE="$(sed -n 's/^const managedPGImage = "\(.*\)"/\1/p' internal/controller/managed.go)"
export KUBECONFIG="${TMPDIR:-/tmp}/$CLUSTER.kubeconfig"
LOG="${TMPDIR:-/tmp}/$CLUSTER"
FAILED=0
say() { printf '\n== %s ==\n' "$*"; }
now() { python3 -c 'import time; print(f"{time.time():.1f}")'; }
since() { python3 -c "import time; print(round(time.time()-$1,1))"; }
check() { if [[ "$2" == "$3" ]]; then echo "OK: $1 ($2)"; else echo "FAIL: $1: got '$2', want '$3'"; FAILED=1; fi; }
get() { kubectl get trussinstance "$1" -o jsonpath="{.status.$2}" 2>/dev/null; }
cond() { get "$1" "conditions[?(@.type==\"$2\")].$3"; }
sql() { kubectl exec "$(kubectl get cluster "$1-pg" -o jsonpath='{.status.currentPrimary}')" -c postgres -- psql -qAtX -d truss -c "$2"; }
# until_is <seconds> <wanted> <command...>
until_is() {
  local end=$((SECONDS+$1)) want="$2" got=""; shift 2
  while (( SECONDS < end )); do got="$("$@" 2>/dev/null || true)"; [[ "$got" == "$want" ]] && return 0; sleep 1; done
  echo "FAIL: still '$got' instead of '$want' after waiting: $*"; FAILED=1; return 1
}
load() { docker save "$1" -o "$LOG.tar"; kind load image-archive "$LOG.tar" --name "$CLUSTER" >/dev/null 2>&1; rm -f "$LOG.tar"; }

up() {
  kind create cluster --name "$CLUSTER" --wait 120s
  docker build -q -t "truss-operator:$V" . >/dev/null
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$V" ../apps/api >/dev/null
  docker pull -q "$PG_IMAGE" >/dev/null
  local img; for img in "truss-operator:$V" "ghcr.io/binarysquadd/truss-api:$V" "$PG_IMAGE"; do load "$img"; done
  kubectl apply --server-side -f "https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v$CNPG_VERSION/cnpg-$CNPG_VERSION.yaml" >/dev/null
  kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/v$CERT_MANAGER_VERSION/cert-manager.yaml" >/dev/null
  kubectl apply -f - >/dev/null <<'Y'
apiVersion: v1
kind: Secret
metadata: { name: backup-creds }
stringData: { ACCESS_KEY_ID: drillkey, SECRET_ACCESS_KEY: drillsecret }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: s3 }
spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 2Gi } } }
---
apiVersion: v1
kind: Service
metadata: { name: s3 }
spec: { selector: { app: s3 }, ports: [{ port: 9000 }] }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: s3 }
spec:
  selector: { matchLabels: { app: s3 } }
  strategy: { type: Recreate }
  template:
    metadata: { labels: { app: s3 } }
    spec:
      securityContext: { runAsUser: 0 }
      containers:
        - name: s3
          image: rustfs/rustfs:1.0.3
          env:
            - { name: RUSTFS_ACCESS_KEY, value: drillkey }
            - { name: RUSTFS_SECRET_KEY, value: drillsecret }
            - { name: RUSTFS_VOLUMES, value: /data }
            - { name: RUSTFS_ADDRESS, value: ":9000" }
          readinessProbe: { tcpSocket: { port: 9000 } }
          volumeMounts: [{ name: data, mountPath: /data }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: s3 } }]
Y
  kubectl wait --for=condition=Available deploy --all -A --timeout=400s >/dev/null
  kubectl run mkbucket --image=curlimages/curl:8.17.0 --restart=Never -- -sf --retry 10 --retry-all-errors -X PUT --aws-sigv4 aws:amz:us-east-1:s3 -u drillkey:drillsecret http://s3:9000/backups >/dev/null
  kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/mkbucket --timeout=120s >/dev/null
  make manifests kustomize >/dev/null
  local i; for i in $(seq 1 20); do
    bin/kustomize build config/default | sed "s#image: controller:latest#image: truss-operator:$V#" | kubectl apply --server-side -f - >/dev/null 2>"$LOG.err" && break; sleep 5
  done
  kubectl -n operator-system scale deploy/operator-controller-manager --replicas=1 >/dev/null
  kubectl -n operator-system rollout status deploy/operator-controller-manager --timeout=180s
}

instance() { # instance <name> <profile> <extra spec line>
  cat <<Y
apiVersion: apps.truss.binarysquad.org/v1beta1
kind: TrussInstance
metadata: { name: $1 }
spec:
  version: "$V"
  scaling: { profile: $2 }
  dependencies: { postgres: { mode: managed } }
  backup: { enabled: true, destinationPath: "s3://backups/truss", endpointURL: "http://s3:9000", existingSecret: backup-creds }
  $3
Y
}

# writer <instance>: inserts rows one by one and logs "id time" for each confirmed one.
writer() {
  kubectl exec "$(kubectl get cluster "$1-pg" -o jsonpath='{.status.currentPrimary}')" -c postgres -- bash -c \
    'while true; do psql -qAtX -F " " -d truss -c "insert into notes(body) values (md5(random()::text)) returning id, extract(epoch from at)" || exit 0; sleep 0.1; done' >> "$LOG.$1.rows" 2>/dev/null &
  WRITER=$!
}
# stop_writer [instance]: the loop inside the pod outlives the connection to it.
stop_writer() {
  [[ -z "${1:-}" ]] || kubectl exec "$(kubectl get cluster "$1-pg" -o jsonpath='{.status.currentPrimary}')" -c postgres -- bash -c 'for p in /proc/[0-9]*; do grep -qs "insert into notes" $p/cmdline && [ "${p#/proc/}" != $$ ] && kill "${p#/proc/}"; done; true' >/dev/null 2>&1 || true
  kill "$WRITER" 2>/dev/null || true; wait "$WRITER" 2>/dev/null || true
}

# The login the API uses, over the network and with its new password.
app_login() {
  local uri; uri="$(kubectl get secret "$1-pg-app" -o jsonpath='{.data.uri}' | base64 -d)"
  check "app login works" "$(kubectl exec "$(kubectl get cluster "$1-pg" -o jsonpath='{.status.currentPrimary}')" -c postgres -- psql "$uri" -qAtXc 'select current_user')" truss
}

# compare <old> <new> <target epoch>: confirmed rows against restored ones.
compare() {
  sql "$2" "select id, extract(epoch from at) from notes order by id" > "$LOG.restored"
  python3 - "$LOG.$1.rows" "$LOG.restored" "$3" <<'P'
import sys
def read(path, sep):
    rows = [l.split(sep) for l in open(path)]
    return {int(r[0]): float(r[1]) for r in rows if len(r) == 2 and r[1].strip()}
confirmed, restored, target = read(sys.argv[1], " "), read(sys.argv[2], "|"), float(sys.argv[3])
before = {i for i, t in confirmed.items() if t <= target}
after = {i for i, t in confirmed.items() if t > target}
missing = before - restored.keys()
print(f"RESULT confirmed before the target: {len(before)}, missing after the restore: {len(missing)}")
print(f"RESULT confirmed after the target: {len(after)}, present after the restore: {len(after & restored.keys())}")
print(f"RESULT data lost before the target: {target - max((confirmed[i] for i in before - missing), default=target):.1f}s")
P
}

# A database as an earlier Truss release left it: built-in backups, one base backup, some rows.
migrate() {
  say "built-in backups, plugin not installed"
  kubectl apply --server-side --field-manager=truss-operator -f - >/dev/null <<Y
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: demo-pg }
spec:
  instances: 1
  imageName: $OLD_PG_IMAGE
  storage: { size: 2Gi }
  bootstrap: { initdb: { database: truss, owner: truss, postInitSQL: ['ALTER ROLE "truss" CREATEROLE CREATEDB'] } }
  backup:
    barmanObjectStore:
      destinationPath: s3://backups/truss
      endpointURL: http://s3:9000
      s3Credentials: { accessKeyId: { name: backup-creds, key: ACCESS_KEY_ID }, secretAccessKey: { name: backup-creds, key: SECRET_ACCESS_KEY } }
Y
  kubectl wait --for=condition=Ready cluster/demo-pg --timeout=400s >/dev/null
  sql demo "create table notes(id bigserial primary key, at timestamptz not null default clock_timestamp(), body text); alter table notes owner to truss; insert into notes(body) select 'old backup' from generate_series(1,100)"
  kubectl apply -f - >/dev/null 2>&1 <<'Y'
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata: { name: demo-first }
spec: { cluster: { name: demo-pg }, method: barmanObjectStore }
Y
  until_is 180 completed kubectl get backup demo-first -o jsonpath='{.status.phase}'
  instance demo small "" | kubectl apply -f - >/dev/null
  until_is 120 BuiltInArchiving cond demo DatabaseArchived reason
  check "built-in backup kept without the plugin" "$(kubectl get cluster demo-pg -o jsonpath='{.spec.backup.barmanObjectStore.destinationPath}')" s3://backups/truss
  echo "message: $(cond demo DatabaseArchived message)"

  say "the plugin is installed"
  local t0; t0="$(now)"
  kubectl apply -f "https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/v$PLUGIN_VERSION/manifest.yaml" >/dev/null
  until_is 240 demo-pg kubectl get cluster demo-pg -o jsonpath='{.spec.plugins[0].parameters.barmanObjectName}'
  until_is 300 "true true" kubectl get pod demo-pg-1 -o jsonpath='{.status.initContainerStatuses[?(@.name=="plugin-barman-cloud")].ready} {.status.containerStatuses[0].ready}'
  until_is 300 1 bash -c "kubectl get trussinstance demo -o jsonpath='{.status.database.recovery.earliest}' | grep -c Z"
  check "archiving" "$(cond demo DatabaseArchived reason)" Archiving
  echo "RESULT moved to the plugin $(since "$t0")s after its installation, without a manual step"
  check "built-in config removed" "$(kubectl get cluster demo-pg -o jsonpath='{.spec.backup}')" ""
  check "schedule uses the plugin" "$(kubectl get scheduledbackup demo-pg-backup -o jsonpath='{.spec.method}')" plugin
  check "image unchanged" "$(kubectl get cluster demo-pg -o jsonpath='{.spec.imageName}')" "$OLD_PG_IMAGE"
  check "rows still there" "$(sql demo 'select count(*) from notes')" 100
  echo "recovery window: $(get demo database.recovery)"
}

restore() {
  say "write, delete everything by accident, keep writing"
  : > "$LOG.demo.rows"
  sql demo "select id, extract(epoch from at) from notes" | tr '|' ' ' > "$LOG.demo.rows"
  writer demo; sleep 20
  local target epoch t0 cmd new
  read -r epoch target <<<"$(sql demo "select extract(epoch from t) || ' ' || to_char(t at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from (select clock_timestamp() t) x")"
  sql demo "delete from notes"
  echo "deleted all rows just after $target; left now: $(sql demo 'select count(*) from notes')"
  sleep 10
  t0="$(now)"
  # The command the dashboard shows.
  cmd="$(docker run --rm -e TRUSS_INSTANCE=default/demo "ghcr.io/binarysquadd/truss-api:$V" node --input-type=module -e "import { restorePlan } from './src/lib/pitr.js'; const p = restorePlan(new Date('$target')); console.log(p.instance); console.log(p.command)")"
  new="$(head -1 <<<"$cmd")"; echo "$new" > "$LOG.new"
  eval "$(tail -n +2 <<<"$cmd")"
  sleep 3; echo "first status: $(cond "$new" DependenciesReady reason): $(cond "$new" DependenciesReady message)"
  until_is 420 "$new-pg" kubectl get cluster "$new-pg" -o jsonpath='{.metadata.name}'
  echo "RESULT waited $(since "$t0")s for the archive to reach the target"
  local t1; t1="$(now)"
  until_is 600 t sql "$new" "select not pg_is_in_recovery()"
  echo "RESULT database readable $(since "$t1")s after that, $(since "$t0")s after the request"
  until_is 300 True cond "$new" DependenciesReady status
  kubectl wait --for=create "deploy/$new-api" --timeout=180s >/dev/null
  kubectl wait --for=condition=Available "deploy/$new-api" --timeout=180s >/dev/null
  echo "RESULT Truss API running on the restored database $(since "$t0")s after the request"
  stop_writer demo
  compare demo "$new" "$epoch"
  check "source still running, not rewound" "$(sql demo 'select count(*) > 0 and min(at) > to_timestamp('"$epoch"') from notes')" t
  check "archive folder of the new database" "$(kubectl get objectstore "$new-pg" -o jsonpath='{.metadata.name}')" "$new-pg"
  app_login "$new"
  check "app role kept its rights" "$(sql "$new" "select rolcreatedb and rolcreaterole from pg_roles where rolname='truss'")" t
  [[ "$(kubectl get secret "$new-app" -o jsonpath='{.data.ENCRYPTION_KEY}')" == "$(kubectl get secret demo-app -o jsonpath='{.data.ENCRYPTION_KEY}')" ]] && echo "OK: same encryption key" || { echo "FAIL: the encryption key differs"; FAILED=1; }
  until_is 400 Archiving cond "$new" DatabaseArchived reason && until_is 300 true bash -c "kubectl get trussinstance $new -o jsonpath='{.status.database.recovery.earliest}' | grep -q Z && echo true"
  check "the restored database backs itself up" "$(cond "$new" DatabaseArchived status)" True
  check "same Postgres image as the source" "$(kubectl get cluster "$new-pg" -o jsonpath='{.spec.imageName}')" "$OLD_PG_IMAGE"
  check "the restore cannot be changed afterwards" "$(kubectl patch trussinstance "$new" --type=merge -p '{"spec":{"restore":{"from":"other"}}}' 2>&1 | grep -c 'only works on a new instance')" 1
  kubectl delete trussinstance "$new" --timeout=60s >/dev/null
}

# expect_refusal <name> <reason> <target>
expect_refusal() {
  instance "$1" small "restore: { from: demo, targetTime: \"$3\" }" | kubectl apply -f - >/dev/null
  until_is 40 "$2" cond "$1" DependenciesReady reason || true
  echo "OK: $2: $(cond "$1" DependenciesReady message)"
  check "no database created" "$(kubectl get cluster "$1-pg" --ignore-not-found -o name)" ""
  kubectl delete trussinstance "$1" --timeout=60s >/dev/null
}

faults() {
  say "impossible targets"
  expect_refusal early RestoreTargetTooEarly 2020-01-01T00:00:00Z
  expect_refusal future RestoreTargetInFuture 2099-01-01T00:00:00Z
  check "same name refused" "$(instance demo2 small 'restore: { from: demo2 }' | kubectl apply -f - 2>&1 | grep -c 'another name')" 1

  say "quorum database: the archive becomes unreachable"
  # New names each time: the archive keeps the folder of a deleted instance.
  local t0 three="three$RANDOM" down="down$RANDOM"; t0="$(now)"
  instance $three medium 'restore: { from: demo }' | kubectl apply -f - >/dev/null
  until_is 600 3 kubectl get cluster $three-pg -o jsonpath='{.status.readyInstances}'
  until_is 60 True cond $three DatabaseRedundant status
  echo "RESULT restored to the end of the archive with 3 instances in $(since "$t0")s"
  check "quorum failover on the restored database" "$(kubectl get cluster $three-pg -o jsonpath='{.spec.postgresql.synchronous.failoverQuorum}')" true
  until_is 300 Archiving cond $three DatabaseArchived reason
  kubectl delete trussinstance $three --timeout=60s >/dev/null

  instance "$three" small 'restore: { from: demo }' | kubectl apply -f - >/dev/null
  until_is 200 RestoreFailing cond "$three" DependenciesReady reason || true
  echo "using the name of a deleted instance again: $(cond "$three" DependenciesReady reason)"
  kubectl delete trussinstance "$three" --timeout=60s >/dev/null

  kubectl scale deploy/s3 --replicas=0 >/dev/null; kubectl wait --for=delete pod -l app=s3 --timeout=60s >/dev/null
  t0="$(now)"; sql demo "insert into notes(body) values ('archive down'); select pg_switch_wal()" >/dev/null
  until_is 600 ArchivingFailing cond demo DatabaseArchived reason
  echo "RESULT stopped archiving noticed after $(since "$t0")s: $(cond demo DatabaseArchived message)"
  check "writes still work" "$(sql demo "insert into notes(body) values ('still up') returning 1")" 1
  kubectl create clusterrolebinding drill-metrics --clusterrole=operator-metrics-reader --serviceaccount=default:default --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n operator-system port-forward deploy/operator-controller-manager 18443:8443 >/dev/null & local pf=$!; sleep 3
  curl -sk -H "Authorization: Bearer $(kubectl create token default)" https://127.0.0.1:18443/metrics | grep '^truss_operator_database_\(archiving\|recovery\)' || { echo "FAIL: no metrics"; FAILED=1; }
  kill $pf
  # The newest file cannot be read now, but the restore was asked for already.
  t0="$(now)"
  instance $down small 'restore: { from: demo }' | kubectl apply -f - >/dev/null
  until_is 400 RestoreFailing cond $down DependenciesReady reason || true
  echo "RESULT restore without an archive reported after $(since "$t0")s: $(cond $down DependenciesReady message)"
  kubectl scale deploy/s3 --replicas=1 >/dev/null; t0="$(now)"
  until_is 600 Archiving cond demo DatabaseArchived reason
  echo "RESULT archiving resumed by itself $(since "$t0")s after the archive came back"
  until_is 600 True cond $down DependenciesReady status || true
  echo "RESULT the waiting restore: $(cond $down DependenciesReady reason) $(since "$t0")s after the archive came back"
  kubectl delete trussinstance $down --timeout=60s >/dev/null
}

disaster() {
  say "the database and its instance are lost"
  sql demo "select id, extract(epoch from at) from notes" | tr '|' ' ' > "$LOG.demo.rows"
  writer demo; sleep 330
  kubectl get secret demo-app -o jsonpath='{.data.ENCRYPTION_KEY}' > "$LOG.key"
  # Cut the bucket off first: a deleted pod stops cleanly and stores its last file, a lost server does not.
  local lost; lost="$(now)"
  kubectl delete service s3 >/dev/null
  kubectl delete pod -l cnpg.io/cluster=demo-pg --grace-period=0 --force >/dev/null 2>&1
  kubectl delete trussinstance demo --timeout=60s >/dev/null
  stop_writer
  until_is 120 "" kubectl get cluster demo-pg --ignore-not-found -o name
  until_is 120 "" kubectl get secret demo-app --ignore-not-found -o name
  kubectl expose deploy s3 --port=9000 >/dev/null
  instance back small 'restore: { from: demo }' | kubectl apply -f - >/dev/null
  until_is 60 EncryptionKeyMissing cond back DependenciesReady reason
  echo "message: $(cond back DependenciesReady message)"
  kubectl create secret generic back-app --from-literal=ENCRYPTION_KEY="$(base64 -d < "$LOG.key")" >/dev/null
  local t0; t0="$(now)"
  until_is 600 t sql back "select not pg_is_in_recovery()"
  echo "RESULT database back $(since "$t0")s after the key was there"
  compare demo back "$lost"
  until_is 300 True cond back DependenciesReady status
  app_login back

  say "without the old instance to ask, a target before the first backup"
  instance blind small 'restore: { from: demo, targetTime: "2020-01-01T00:00:00Z" }' | kubectl apply -f - >/dev/null
  kubectl create secret generic blind-app --from-literal=ENCRYPTION_KEY=x >/dev/null
  until_is 400 RestoreFailing cond blind DependenciesReady reason || true
  echo "message: $(cond blind DependenciesReady message)"
  kubectl delete trussinstance blind --timeout=60s >/dev/null

  say "without the old instance to ask, a target after the archive ends"
  instance late small "restore: { from: demo, targetTime: \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\" }" | kubectl apply -f - >/dev/null
  kubectl create secret generic late-app --from-literal=ENCRYPTION_KEY=x >/dev/null
  until_is 400 RestoreFailing cond late DependenciesReady reason || true
  echo "message: $(cond late DependenciesReady message)"
}

case "${1:-}" in
  up) up ;;
  migrate|restore|faults|disaster) "$1"; [[ "$FAILED" == 0 ]] && echo "$1 PASSED" || { echo "$1 FAILED"; exit 1; } ;;
  down) kind delete cluster --name "$CLUSTER"; rm -f "$LOG".* ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
