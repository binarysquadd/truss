#!/usr/bin/env bash
# Runs the API integration tests and the browser tests against a complete stack built from this checkout.
#
#   hack/e2e-suites.sh [integration] [auth] [browser]     default: all three
#
# TAG         image tag for this checkout             e2e-suites
# SKIP_BUILD  1 = the images with that tag already exist
# E2E_CHANNEL chrome = use the installed Chrome. Otherwise run `npx playwright install chromium` first.
# GREP        run only the browser tests that match
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"; cd "$here"
PARTS="${*:-integration auth browser}" TAG="${TAG:-e2e-suites}"
export TRUSS_VERSION="$TAG" TEST_API_PORT="${TEST_API_PORT:-8788}" TEST_DASHBOARD_PORT="${TEST_DASHBOARD_PORT:-3001}" TEST_DB_PORT="${TEST_DB_PORT:-55432}" TEST_OAUTH_PORT="${TEST_OAUTH_PORT:-14444}" TRUSS_MCP_PORT="${TRUSS_MCP_PORT:-18765}"
export TEST_API_URL="http://localhost:$TEST_API_PORT" E2E_BASE_URL="http://localhost:$TEST_DASHBOARD_PORT"
env_file="$(mktemp)" failed=0
rand() { openssl rand -hex 16; }
sed -E "s/^(ENCRYPTION_KEY)=.*/\1=$(rand)$(rand)/" .env.selfhosted.example | grep -v '^COMPOSE_PROJECT_NAME=' \
  | while IFS= read -r l; do case "$l" in *=GENERATE_*) echo "${l%%=*}=$(rand)" ;; *) echo "$l" ;; esac; done >"$env_file"
base=(docker compose -p truss-e2e-suites --env-file "$env_file" -f docker-compose.selfhosted.yml -f docker-compose.test.yml)
auth=("${base[@]}" -f docker-compose.test-auth.yml)
cleanup() { "${auth[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; rm -f "$env_file"; }
trap cleanup EXIT
say() { printf '\n== %s ==\n' "$*"; }
healthy() {
  for _ in $(seq 60); do curl -fsS "$TEST_API_URL/api/health" >/dev/null 2>&1 && curl -fsS "$E2E_BASE_URL/api/health" >/dev/null 2>&1 && return; sleep 2; done
  echo "the API is not healthy"; "${base[@]}" ps -a; "${base[@]}" logs --tail 40 truss-api; exit 1
}

if [ -z "${SKIP_BUILD:-}" ]; then
  say "build the images from this checkout"
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$TAG" -f apps/api/Dockerfile apps/api
  docker build -q -t "ghcr.io/binarysquadd/truss-dashboard:$TAG" -f selfhosted/Dockerfile.dashboard .
  docker build -q -t "ghcr.io/binarysquadd/truss-mcp:$TAG" -f apps/mcp/Dockerfile apps/mcp
fi

# Each suite gets a new install, because an install holds one organization and one project.
start() {
  say "start every service, with sign-in switched off"
  "${base[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  "${base[@]}" up -d >/dev/null 2>&1 || { "${base[@]}" ps -a; exit 1; }
  healthy
}
case " $PARTS " in *" integration "*)
  start; say "API integration tests"
  password="$(sed -n 's/^DB_PASSWORD=//p' "$env_file")"
  TEST_DB_URL="postgres://truss:$password@localhost:$TEST_DB_PORT/truss?sslmode=disable" node --test --test-concurrency=1 apps/api/tests/*.test.js || failed=1
esac
case " $PARTS " in *" browser "*)
  start; say "browser tests"
  (cd apps/dashboard && node ../../node_modules/@playwright/test/cli.js test --project=chromium --reporter=list ${GREP:+-g "$GREP"}) || failed=1
esac
case " $PARTS " in *" auth "*)
  say "sign-in tests, on a new install with sign-in switched on"
  "${base[@]}" down -v --remove-orphans >/dev/null 2>&1
  export TRUSS_ALLOW_SIGNUP=true # one test signs up an ordinary user
  "${auth[@]}" up -d >/dev/null 2>&1 || { "${auth[@]}" ps -a; exit 1; }
  healthy
  for _ in $(seq 30); do "${auth[@]}" logs truss-api 2>/dev/null | grep -q "Default admin created" && break; sleep 1; done
  TEST_AUTH_MODE=1 node --test --test-concurrency=1 apps/api/tests/auth-flow.test.js || failed=1
esac
[ "$failed" = 0 ] || { printf '\nSUITES FAILED\n'; exit 1; }
printf '\nSUITES PASSED\n'
