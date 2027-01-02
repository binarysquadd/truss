#!/usr/bin/env bash
# Every test of this checkout, with images built from it once. Needs Docker, kind, helm, kubectl, Go and Node.
# Takes about an hour and needs about 4 GB of memory for Docker. Everything it makes is removed at the end.
#
#   hack/e2e-all.sh [checks] [suites] [compose] [helm] [operator] [observability]     default: all, one after the other
#
# TAG             image tag for this checkout                  e2e-all
# SKIP_BUILD      1 = the images with that tag already exist
# LOGS            folder for the full logs                     a temporary folder
# E2E_KUBECONFIG  kubeconfig of the kind clusters              a temporary file. Yours is never used.
# E2E_CHANNEL     chrome = use the installed Chrome for the browser tests
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"; cd "$here"
PARTS="${*:-checks suites compose helm operator observability}"
export TAG="${TAG:-e2e-all}" LOGS="${LOGS:-$(mktemp -d)}"
mkdir -p "$LOGS"
results=() failed=0
run() { # run <name> <command...>
  local name="$1" from=$SECONDS; shift
  echo "... $name"
  if "$@" >"$LOGS/$name.log" 2>&1; then results+=("pass  $name  $((SECONDS - from))s"); else failed=1; results+=("FAIL  $name  $((SECONDS - from))s  $LOGS/$name.log"); fi
  echo "${results[$((${#results[@]} - 1))]}"
}
part() { case " $PARTS " in *" $1 "*) ;; *) return 1 ;; esac; }

unit() { # twice on one database: a test may not leave anything behind
  local pg=truss-e2e-unit-pg rc=0
  docker run -d --name "$pg" -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 postgres:16-alpine >/dev/null || return 1
  until docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do sleep 1; done
  TEST_DATABASE_URL="postgres://postgres:test@$(docker port "$pg" 5432 | head -1)/postgres"; export TEST_DATABASE_URL
  for _ in 1 2; do (cd apps/api && node --test --test-concurrency=1 tests/unit/*.test.js) || rc=1; done
  docker rm -f -v "$pg" >/dev/null
  return $rc
}
mcp() { (cd apps/mcp && node --test tests/*.test.js); }
dashboard() { (cd apps/dashboard && node ../../node_modules/typescript/bin/tsc -b && node ../../node_modules/vite/bin/vite.js build --outDir "$LOGS/dashboard" --emptyOutDir); }
chart() {
  helm lint charts/truss && helm template t charts/truss >/dev/null \
    && helm template t charts/truss --set allowSignup=null --set mcp.browserSignIn=null | grep -q 'REGISTRATION_ENABLED, value: "true"' \
    && helm template t charts/truss --set observability.backends.enabled=true --set observability.serviceMonitor.enabled=true --set observability.prometheusRule.enabled=true --set observability.grafanaDashboard.enabled=true >/dev/null
}
operator_unit() { make -C operator test; }
images() {
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$TAG" -f apps/api/Dockerfile apps/api \
    && docker build -q -t "ghcr.io/binarysquadd/truss-dashboard:$TAG" -f selfhosted/Dockerfile.dashboard . \
    && docker build -q -t "ghcr.io/binarysquadd/truss-mcp:$TAG" -f apps/mcp/Dockerfile apps/mcp \
    && docker build -q -t "ghcr.io/binarysquadd/truss-operator:$TAG" operator
}

if part checks; then run unit unit; run mcp mcp; run dashboard dashboard; run chart chart; run operator-unit operator_unit; fi
if [ -z "${SKIP_BUILD:-}" ] && [ "$PARTS" != checks ]; then run images images; [ "$failed" = 0 ] || { echo "stopped"; exit 1; }; fi
export SKIP_BUILD=1
if part suites; then run suites hack/e2e-suites.sh; fi
if part compose; then run compose-install hack/e2e-compose-install.sh; fi
if part helm; then run helm-install hack/e2e-helm-install-kind.sh; fi
if part operator; then run operator-install operator/hack/e2e-install-kind.sh; run operator-kind operator/hack/e2e-kind.sh; fi
if part observability; then
  run compose-observability env TRUSS_PORT=13800 TRUSS_OAUTH_PORT=13801 TRUSS_MCP_PORT=13802 TRUSS_PROMETHEUS_PORT=13803 TRUSS_GRAFANA_PORT=13804 hack/e2e-compose.sh
  run helm-observability hack/e2e-helm-kind.sh
fi
printf '\n'; printf '%s\n' "${results[@]}"
exit $failed
