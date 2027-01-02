#!/usr/bin/env bash
# Installs this checkout with install.sh, installs a second copy next to it, and upgrades a published
# release that holds real data. Everything it creates is named truss-e2e-* and removed at the end.
#
#   hack/e2e-compose-install.sh [fresh] [second] [upgrade]     default: all three
#
# FROM         published release to upgrade from             0.5.0
# TAG          image tag for this checkout                   e2e-install
# SKIP_BUILD   1 = the images with that tag already exist
# KEEP         1 = leave the containers running at the end
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"; cd "$here"
FROM="${FROM:-0.5.0}" TAG="${TAG:-e2e-install}" PARTS="${*:-fresh second upgrade}"
work="$(mktemp -d)"
projects=()
images=(truss-api truss-dashboard truss-mcp)
failed=0

say() { printf '\n== %s ==\n' "$*"; }
bad() { failed=1; echo "FAIL  $*"; }
ok() { echo "ok    $*"; }
# dc <project> <arguments>: the documented command, run in the folder of that install
dc() { local p="$1"; shift; (cd "$work/$p" && docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted "$@"); }
setting() { sed -n "s/^$2=//p" "$work/$1/.env.selfhosted" | tail -1; }
stop() { dc "$1" down -v --remove-orphans >/dev/null 2>&1 || true; }
cleanup() {
  if [ -z "${KEEP:-}" ]; then for p in ${projects[@]+"${projects[@]}"}; do stop "$p"; done; rm -rf "$work"; else echo "kept: $work"; fi
}
trap cleanup EXIT

if [ -z "${SKIP_BUILD:-}" ]; then
  say "build the images from this checkout"
  docker build -q -t "ghcr.io/binarysquadd/truss-api:$TAG" -f apps/api/Dockerfile apps/api
  docker build -q -t "ghcr.io/binarysquadd/truss-dashboard:$TAG" -f selfhosted/Dockerfile.dashboard .
  docker build -q -t "ghcr.io/binarysquadd/truss-mcp:$TAG" -f apps/mcp/Dockerfile apps/mcp
fi

# The unreleased Compose file, with the image version that the release will write into it.
mkdir "$work/bin"
released="$(sed -n 's/^VERSION="${TRUSS_VERSION:-\(.*\)}".*/\1/p' install.sh)"
sed "s/TRUSS_VERSION:-$released}/TRUSS_VERSION:-$TAG}/" docker-compose.selfhosted.yml >"$work/new-compose.yml"
[ "$(grep -c "TRUSS_VERSION:-$TAG}" "$work/new-compose.yml")" = 3 ] || { echo "the Compose file has no version to replace"; exit 1; }
sed "s/TRUSS_VERSION:-$released}/TRUSS_VERSION:-$TAG}/" install.sh >"$work/install.sh"
# install.sh downloads the Compose file and the truss command of its release. Answer both from this checkout.
real_curl="$(command -v curl)"
cat >"$work/bin/curl" <<SH
#!/bin/sh
case "\$*" in *"/v$TAG/docker-compose.selfhosted.yml"*) cp "$work/new-compose.yml" docker-compose.selfhosted.yml.new ;; *"/v$TAG/selfhosted/truss"*) cp "$here/selfhosted/truss" truss.new ;; *) exec "$real_curl" "\$@" ;; esac
SH
chmod +x "$work/bin/curl"

# No container may have restarted, exited with an error or logged one.
inspect() {
  local p="$1" since="${2:-}" id line
  for id in $(dc "$p" ps -aq); do
    line="$(docker inspect -f '{{.Name}} restarts={{.RestartCount}} state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$id")"
    case "$line" in *" restarts=0 state=running "*"oom=false" | *" restarts=0 state=exited exit=0 oom=false") ;; *) bad "container $line" ;; esac
  done
  dc "$p" logs --no-color --no-log-prefix ${since:+--since "$since"} truss-api >"$work/$p.api.log" 2>&1
  if grep -E '"level":(50|60)|"level":"(error|fatal)"|UnhandledPromise|TypeError|ReferenceError' "$work/$p.api.log" >"$work/$p.errors"; then
    bad "the API of $p logged $(wc -l <"$work/$p.errors" | tr -d ' ') error(s):"; cut -c1-400 "$work/$p.errors" | sort | uniq -c | head -20
  else ok "no errors in the API log of $p"; fi
  dc "$p" logs --no-color ${since:+--since "$since"} kratos hydra keto oathkeeper postgres rustfs flagd valkey truss-mcp truss-dashboard >"$work/$p.other.log" 2>&1
  echo "      other services: $(grep -cE '"level":"(error|fatal)"| (ERROR|FATAL|PANIC):|\[(error|crit|emerg)\]' "$work/$p.other.log" || true) error line(s)"
  grep -E '"level":"(error|fatal)"| (ERROR|FATAL|PANIC):|\[(error|crit|emerg)\]' "$work/$p.other.log" | cut -c1-260 | sed -E 's/[0-9]{4}-[0-9-]+[T ][0-9:.]+Z?//g' | sort | uniq -c | sort -rn | head -8 || true
}

# install <project> <port>: what a person does, with a name and ports of its own
install() {
  local p="$1" port="$2"
  projects+=("$p")
  (cd "$work" && PATH="$work/bin:$PATH" TRUSS_DIR="$p" COMPOSE_PROJECT_NAME="$p" TRUSS_PORT="$port" TRUSS_OAUTH_PORT=$((port + 1)) TRUSS_MCP_PORT=$((port + 2)) sh install.sh) >"$work/$p.install.log" 2>&1 \
    || { tail -30 "$work/$p.install.log"; bad "install.sh failed for $p"; return 1; }
}
# drive <project> <port> <seed|check|sessions> [settings]
drive() {
  local p="$1" port="$2" what="$3"; shift 3
  env BASE="http://localhost:$port" OAUTH="http://localhost:$((port + 1))" GATEWAY="$(dc "$p" port oathkeeper 4455 2>/dev/null || true)" STATE="$work/$p.state.json" ADMIN_PASSWORD="$(setting "$p" TRUSS_BOOTSTRAP_ADMIN_PASSWORD)" "$@" \
    node hack/e2e/truss.mjs "$what" && return
  bad "$p: $what"
  if [ "$what" = seed ]; then exit 1; fi
}

# old_release <project> <port> <name> <password>: runs every check on the published release. Its own bugs are not
# failures of this checkout, so only their names are kept, for the comparison after going back.
old_release() {
  env BASE="http://localhost:$2" OAUTH="http://localhost:$(($2 + 1))" STATE="$work/$1.state.json" ADMIN_PASSWORD="$4" SIGNUP=open MCP="" AGENTS=old REALTIME="$FROM" USE_INVITE=no \
    node hack/e2e/truss.mjs check | sed "s/^FAIL /known bug or regression in $FROM: /" | tee "$work/$3.out" || true
  grep -qE "^All steps passed|step\(s\) failed" "$work/$3.out" || bad "the check of $FROM did not finish"
  sed -n "s/^known bug or regression in $FROM: *\([^:]*\):.*/\1/p" "$work/$3.out" | sort >"$work/$3.bugs"
}

case " $PARTS " in *" fresh "* | *" second "*)
  a=truss-e2e-a; port=13300
  say "fresh install"
  install "$a" "$port"
  [ "$(stat -c %a "$work/$a/.env.selfhosted" 2>/dev/null || stat -f %Lp "$work/$a/.env.selfhosted")" = 600 ] && ok "only the owner can read the secrets" || bad "the env file can be read by others"
  grep -q "$(setting "$a" TRUSS_BOOTSTRAP_ADMIN_PASSWORD)" "$work/$a.install.log" && ok "the password is shown once at the end" || bad "no password at the end of the install"
  drive "$a" "$port" seed SIGNUP=closed
  drive "$a" "$port" check SIGNUP=closed AGENTS=on
  drive "$a" "$port" check SIGNUP=closed AGENTS=on MCP="http://localhost:$((port + 2))/mcp"
  dc "$a" logs truss-api 2>&1 | grep -q "$(setting "$a" TRUSS_BOOTSTRAP_ADMIN_PASSWORD)" && bad "the admin password is in the log" || ok "the admin password is not in the log"
  flags="$(curl -fsS -H 'Content-Type: application/json' -d '{"context":{}}' "http://$(dc "$a" port flagd 8013)/flagd.evaluation.v1.Service/ResolveAll" || true)"
  echo "$flags" | grep -q ':flag-' && ok "flagd answers with the flag that was created" || bad "flagd does not have the new flag: $flags"
  [ "$(dc "$a" exec -T postgres psql -U truss -Atc "SELECT count(*) FROM pg_available_extensions WHERE name = 'vector'")" = 1 ] && ok "pgvector is available" || bad "no pgvector"
  say "run the installer again: same data, same secrets"
  cp "$work/$a/.env.selfhosted" "$work/before.env"
  install "$a" "$port"
  cmp -s "$work/before.env" "$work/$a/.env.selfhosted" && ok "secrets are unchanged" || bad "secrets changed"
  drive "$a" "$port" check SIGNUP=closed AGENTS=on
  say "back up, restore and check the data again"
  (cd "$work/$a" && ./truss backup saved.tar.gz && echo restore | ./truss restore saved.tar.gz) >"$work/restore.log" 2>&1 && ok "backup and restore" || { bad "backup or restore"; tail -20 "$work/restore.log"; }
  drive "$a" "$port" check RESTORED=yes SIGNUP=closed AGENTS=on
  say "stop and start keeps the data"
  dc "$a" down >/dev/null 2>&1; dc "$a" up -d >/dev/null 2>&1
  drive "$a" "$port" check SIGNUP=closed AGENTS=on
  inspect "$a"
  if [ "$(uname)" = Linux ]; then
    say "the API comes back at another address"
    address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(dc "$a" ps -aq truss-api)"; }
    before="$(address)" net="$(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}}{{end}}' "$(dc "$a" ps -q truss-api)")"
    dc "$a" stop truss-api >/dev/null 2>&1
    holders=(); for _ in 1 2 3; do holders+=("$(docker run -d --rm --network "$net" --entrypoint sleep "ghcr.io/binarysquadd/truss-api:$TAG" 300)"); done
    dc "$a" start truss-api >/dev/null 2>&1; after="$(address)"
    [ "$before" != "$after" ] || bad "the address did not change, so this check shows nothing"
    curl -fsS --retry 20 --retry-delay 2 --retry-all-errors -o /dev/null "http://127.0.0.1:$port/api/health" 2>/dev/null && ok "the console finds it again ($before, now $after)" || bad "the console still uses the old address ($before, now $after)"
    docker rm -f "${holders[@]}" >/dev/null
    say "HTTPS on a domain, with a certificate from Caddy's own authority"
    (cd "$work/$a" && export TRUSS_WAIT_HTTPS=2 && ./truss domain app.localhost && ./truss gateway api.localhost) >"$work/domain.log" 2>&1 || true
    get() { curl -skS --retry 10 --retry-delay 2 --retry-all-errors --resolve "$1:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$1$2" || true; }
    [ "$(get app.localhost /api/health)" = 200 ] && ok "the console answers over HTTPS" || { bad "no HTTPS"; tail -5 "$work/domain.log"; dc "$a" logs --tail 20 caddy; }
    [ "$(get app.localhost /.well-known/openid-configuration)" = 200 ] && ok "sign-in for other apps answers on the same name" || bad "OpenID Connect does not answer over HTTPS"
    [ "$(get api.localhost /nothing)" = 404 ] && ok "the gateway answers on its own name" || bad "the gateway does not answer over HTTPS"
    (cd "$work/$a" && ./truss domain off) >>"$work/domain.log" 2>&1 || bad "domain off"
    drive "$a" "$port" check SIGNUP=closed AGENTS=on
  fi
esac

case " $PARTS " in *" second "*)
  say "second install on the same machine"
  if (cd "$work" && mkdir -p other && cd other && PATH="$work/bin:$PATH" COMPOSE_PROJECT_NAME=truss-e2e-a sh ../install.sh) >"$work/clash.log" 2>&1; then bad "an install with a name in use was not refused"; else grep -q "Nothing was changed" "$work/clash.log" && ok "a name in use is refused, with help" || { bad "refused without help"; cat "$work/clash.log"; }; fi
  install truss-e2e-b 13400
  drive truss-e2e-b 13400 seed SIGNUP=closed
  drive truss-e2e-b 13400 check SIGNUP=closed AGENTS=on
  drive truss-e2e-a 13300 check SIGNUP=closed AGENTS=on
  inspect truss-e2e-b
esac
for p in truss-e2e-a truss-e2e-b; do case " ${projects[*]-} " in *" $p "*) [ -n "${KEEP:-}" ] || stop "$p" ;; esac; done

case " $PARTS " in *" upgrade "*)
  u=truss-e2e-u; port=13500; projects+=("$u")
  say "install the published $FROM"
  # The published images are amd64 only, also on ARM machines.
  for image in "${images[@]}"; do docker image inspect "ghcr.io/binarysquadd/$image:$FROM" >/dev/null 2>&1 || docker pull -q --platform linux/amd64 "ghcr.io/binarysquadd/$image:$FROM"; done
  mkdir -p "$work/$u"
  git show "v$FROM:docker-compose.selfhosted.yml" | sed -e "s/\"3000:8080\"/\"$port:8080\"/" -e "s/\"4444:4444\"/\"$((port + 1)):4444\"/" -e "s/\"8765:8765\"/\"$((port + 2)):8765\"/" >"$work/old-compose.yml"
  cp "$work/old-compose.yml" "$work/$u/docker-compose.selfhosted.yml"
  # The env file that the installer of that release writes, plus the name and ports of this test.
  gen() { openssl rand -hex "$1"; }
  cat >"$work/$u/.env.selfhosted" <<ENV
DB_PASSWORD=$(gen 16)
STORAGE_ACCESS_KEY=truss-$(gen 6)
STORAGE_SECRET_KEY=$(gen 20)
VALKEY_PASSWORD=$(gen 16)
ENCRYPTION_KEY=$(gen 32)
KRATOS_COOKIE_SECRET=$(gen 16)
KRATOS_CIPHER_SECRET=$(gen 16)
HYDRA_SECRETS_SYSTEM=$(gen 16)
TRUSS_BOOTSTRAP_ADMIN_EMAIL=admin@truss.local
TRUSS_PUBLIC_URL=http://localhost:$port
COMPOSE_PROJECT_NAME=$u
TRUSS_PORT=$port
TRUSS_OAUTH_PORT=$((port + 1))
TRUSS_MCP_PORT=$((port + 2))
ENV
  cp "$work/$u/.env.selfhosted" "$work/old.env"
  dc "$u" up -d >"$work/$u.up.log" 2>&1 || { tail -20 "$work/$u.up.log"; exit 1; }
  password=""
  for _ in $(seq 60); do
    password="$(dc "$u" logs --no-log-prefix truss-api 2>/dev/null | grep "Default admin" | sed -n 's/.*"password":"\([^"]*\)".*/\1/p' | tail -1 || true)"
    [ -n "$password" ] && break; sleep 3
  done
  [ -n "$password" ] || { echo "no admin password in the $FROM log"; dc "$u" logs --tail 40 truss-api; exit 1; }
  export ADMIN_PASSWORD_OLD="$password"
  drive "$u" "$port" seed ADMIN_PASSWORD="$password" SIGNUP=open
  cp "$work/$u.state.json" "$work/state.first.json"
  say "what already does not work in $FROM"
  old_release "$u" "$port" before "$password"

  # The documented steps: back up, fetch the new Compose file, run up.
  say "back up as documented, then upgrade"
  dc "$u" exec -T postgres pg_dumpall -U truss | gzip >"$work/backup.sql.gz"
  gunzip -t "$work/backup.sql.gz" && ok "backup made ($(wc -c <"$work/backup.sql.gz" | tr -d ' ') bytes)"
  docker cp "$(dc "$u" ps -q rustfs)":/data "$work/files-backup" >/dev/null 2>&1 && ok "files backed up" || bad "the documented copy of the files failed"
  upgraded="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cp "$work/new-compose.yml" "$work/$u/docker-compose.selfhosted.yml"
  dc "$u" up -d >"$work/$u.up.log" 2>&1 || { tail -20 "$work/$u.up.log"; bad "up failed"; }
  dc "$u" ps --format '{{.Image}}' | grep -q "truss-api:$TAG" && ok "the new images are running" || bad "the old image is still running"
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=open AGENTS=no-server
  inspect "$u" "$upgraded"

  say "turn on the MCP server as documented"
  echo "COMPOSE_PROFILES=mcp" >>"$work/$u/.env.selfhosted"
  dc "$u" up -d >/dev/null 2>&1
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=open AGENTS=on

  say "close sign-up as documented"
  echo "TRUSS_ALLOW_SIGNUP=false" >>"$work/$u/.env.selfhosted"
  dc "$u" up -d >/dev/null 2>&1
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=closed AGENTS=on

  say "go back to $FROM"
  back="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cp "$work/old-compose.yml" "$work/$u/docker-compose.selfhosted.yml"
  dc "$u" up -d >/dev/null 2>&1
  old_release "$u" "$port" after "$password"
  worse="$(comm -13 "$work/before.bugs" "$work/after.bugs")"
  [ -z "$worse" ] && ok "everything that worked in $FROM works again" || bad "worked in $FROM before the upgrade, and not after going back: $worse"
  inspect "$u" "$back"

  say "upgrade with the documented second way: run install.sh again"
  cp "$work/old.env" "$work/$u/.env.selfhosted"
  install "$u" "$port"
  cmp -s "$work/old.env" "$work/$u/.env.selfhosted" && ok "the env file is unchanged" || bad "the env file was changed"
  grep "AI agents" "$work/$u.install.log" | grep -q "http" && bad "the installer offers agents an address, but this install has no MCP server" || ok "the installer does not offer an address without an MCP server"
  dc "$u" stop truss-mcp >/dev/null 2>&1
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=open AGENTS=no-server

  say "back to $FROM, then upgrade again and stop the API halfway"
  cp "$work/old-compose.yml" "$work/$u/docker-compose.selfhosted.yml"
  dc "$u" up -d >/dev/null 2>&1
  printf 'COMPOSE_PROFILES=mcp\nTRUSS_ALLOW_SIGNUP=false\n' >>"$work/$u/.env.selfhosted"
  again="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cp "$work/new-compose.yml" "$work/$u/docker-compose.selfhosted.yml"
  dc "$u" up -d >/dev/null 2>&1 &
  up=$!
  for _ in $(seq 8); do dc "$u" kill truss-api >/dev/null 2>&1 || true; sleep 0.4; dc "$u" up -d --no-deps truss-api >/dev/null 2>&1 || true; sleep 0.6; done
  wait "$up" || true
  dc "$u" up -d >/dev/null 2>&1
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=closed AGENTS=on

  say "end every session, as documented"
  dc "$u" exec -T postgres psql -U truss -qc 'UPDATE sessions SET active = false' && sleep 31 # sessions are remembered for 30 seconds
  node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1])); fetch(process.argv[2] + "/api/orgs", { headers: { cookie: "truss_session=" + s.adminCookies.truss_session } }).then((r) => process.exit(r.status === 401 ? 0 : 1))' "$work/$u.state.json" "http://localhost:$port" \
    && ok "an old session is refused" || bad "an old session still works"
  drive "$u" "$port" sessions ADMIN_PASSWORD="$password"
  dc "$u" exec -T postgres psql -U truss -qc 'UPDATE sessions SET active = true'

  say "restart the database under the new API"
  dc "$u" restart postgres >/dev/null 2>&1
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=closed AGENTS=on
  dc "$u" exec -T truss-api true && ok "the API is still running"

  say "restore the $FROM backup into an empty install, as documented"
  stop "$u"
  dc "$u" up -d --wait postgres >/dev/null 2>&1
  gunzip -c "$work/backup.sql.gz" | dc "$u" exec -T postgres psql -U truss -d postgres >"$work/restore.log" 2>&1
  echo "      restore errors: $(grep -c ERROR "$work/restore.log" || true)"; grep ERROR "$work/restore.log" | sort | uniq -c | head
  dc "$u" create rustfs >/dev/null 2>&1; docker cp "$work/files-backup/." "$(dc "$u" ps -aq rustfs)":/data >/dev/null 2>&1 || bad "the documented restore of the files failed"
  dc "$u" run --rm --no-deps -u root --entrypoint chown rustfs -R rustfs /data >/dev/null 2>&1 || bad "the files cannot be given back to the storage service"
  dc "$u" up -d >/dev/null 2>&1
  cp "$work/state.first.json" "$work/$u.state.json"
  drive "$u" "$port" check ADMIN_PASSWORD="$password" SIGNUP=closed AGENTS=on
esac

[ "$failed" = 0 ] || { printf '\nCOMPOSE INSTALL E2E FAILED\n'; exit 1; }
printf '\nCOMPOSE INSTALL E2E PASSED\n'
