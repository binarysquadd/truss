#!/usr/bin/env bash
# Checks install.sh and the truss command without starting containers: what they write, and that
# Docker Compose accepts it. Needs the docker command, not a running Docker.
#
#   hack/test-install.sh [sh|dash|...]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"; shell="${1:-sh}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
real_docker="$(command -v docker)"; failed=0
ok() { echo "ok    $*"; }
bad() { failed=1; echo "FAIL  $*"; }

mkdir "$work/bin"
cat >"$work/bin/docker" <<SH
#!/bin/sh
echo "\$*" >>"$work/docker.log"
case "\$*" in
  info*) [ ! -e "$work/no-docker" ] && echo 8000000000 ;;
  "volume ls"*) cat "$work/volumes" 2>/dev/null || true ;;
  "compose version"*) ;;
  compose*" config"*) exec "$real_docker" "\$@" ;;
  *) ;;
esac
SH
cat >"$work/bin/curl" <<SH
#!/bin/sh
out=; prev=; for a in "\$@"; do [ "\$prev" = -o ] && out=\$a; prev=\$a; done
case "\$*" in
  */docker-compose.selfhosted.yml*) cp "$here/docker-compose.selfhosted.yml" "\$out" ;;
  */selfhosted/truss*) cp "$here/selfhosted/truss" "\$out" ;;
  *cdn-cgi/trace*) echo ip=203.0.113.5 ;;
  */api/health*) ;;
  *) echo "unexpected request: \$*" >&2; exit 22 ;;
esac
SH
printf '#!/bin/sh\nexit 0\n' >"$work/bin/ss"; printf '#!/bin/sh\nexit 1\n' >"$work/bin/lsof"
chmod +x "$work/bin/"*

# run <folder> <options>: installs into that folder
run() { local d="$1"; shift; (cd "$work" && env -u SSH_CONNECTION PATH="$work/bin:$PATH" TRUSS_DIR="$d" "$shell" "$here/install.sh" --yes "$@") >"$work/$d.log" 2>&1; }
truss() { local d="$1"; shift; (cd "$work/$d" && PATH="$work/bin:$PATH" "$shell" ./truss "$@"); }
is() { local got; got="$(sed -n "s/^$2=//p" "$work/$1/.env.selfhosted")"; [ "$got" = "$3" ] && ok "$1: $2=$3" || bad "$1: $2 is '$got', expected '$3'"; }
config() { truss "$1" compose config >"$work/$1.yml" 2>"$work/$1.err" && [ ! -s "$work/$1.err" ] && ok "$1: Compose accepts it without warnings" || { bad "$1: Compose"; cat "$work/$1.err"; }; }
has() { grep -qF -- "$2" "$work/$1.yml" && ok "$1: has $2" || bad "$1: no $2"; }

run local || { cat "$work/local.log"; exit 1; }
is local TRUSS_PUBLIC_URL http://localhost:3000; is local TRUSS_BIND 127.0.0.1; is local TRUST_PROXY_HOPS ""
config local; has local "pgvector/pgvector:0.8.7-pg16-bookworm"; has local "host_ip: 127.0.0.1"
grep -q caddy: "$work/local.yml" && bad "local: HTTPS is on" || ok "local: HTTPS is off"
grep -q "$(sed -n 's/^TRUSS_BOOTSTRAP_ADMIN_PASSWORD=//p' "$work/local/.env.selfhosted")" "$work/local.log" && ok "the password is shown" || bad "no password"

cp "$work/local/.env.selfhosted" "$work/before"; run local && cmp -s "$work/before" "$work/local/.env.selfhosted" && ok "a second run changes no setting" || bad "a second run changed the settings"

run dom --domain HTTPS://Truss.Example.com/ --email me@example.com || cat "$work/dom.log"
is dom TRUSS_DOMAIN truss.example.com; is dom TRUSS_PUBLIC_URL https://truss.example.com; is dom HYDRA_ISSUER_URL https://truss.example.com
is dom TRUST_PROXY_HOPS 2; is dom COMPOSE_PROFILES mcp,https; is dom TRUSS_BOOTSTRAP_ADMIN_EMAIL me@example.com
config dom; has dom "{\$\$TRUSS_DOMAIN} {"; has dom "id: truss.example.com"; has dom "TRUSS_DOMAIN: truss.example.com"
truss dom gateway api.example.com >/dev/null; config dom; has dom "TRUSS_GATEWAY_DOMAIN: api.example.com"
truss dom gateway truss.example.com >/dev/null 2>&1 && bad "the gateway may take the console's name" || ok "the gateway needs its own name"
truss dom domain off >/dev/null; is dom TRUSS_PUBLIC_URL http://localhost:3000; is dom COMPOSE_PROFILES mcp; is dom TRUSS_DOMAIN ""
config dom

run auto --domain auto; is auto TRUSS_PUBLIC_URL https://203-0-113-5.sslip.io
run lan --url http://192.168.1.10:3000; is lan TRUSS_BIND 0.0.0.0; is lan TRUSS_PUBLIC_URL http://192.168.1.10:3000; config lan
run proxy --url https://truss.example.com/; is proxy TRUSS_BIND 127.0.0.1; is proxy TRUST_PROXY_HOPS 2; is proxy TRUSS_DOMAIN truss.example.com; is proxy COMPOSE_PROFILES mcp

truss local set SMTP_HOST=smtp.example.com 'SMTP_PASS=a $b "c" #d\e' >/dev/null; config local
[ "$(truss local compose config --format json | node -pe 'JSON.parse(require("fs").readFileSync(0)).services["truss-api"].environment.SMTP_PASS')" = 'a $$b "c" #d\e' ] && ok "a password with special characters arrives unchanged" || bad "a password with special characters was changed"
truss local set ENCRYPTION_KEY=x >/dev/null 2>&1 && bad "the encryption key can be changed" || ok "the encryption key cannot be changed"
truss local set 'lower=x' >/dev/null 2>&1 && bad "a bad name is accepted" || ok "a bad name is refused"
truss local set SMTP_PASS= >/dev/null; is local SMTP_PASS ""
echo no | truss local uninstall --delete-data >/dev/null 2>&1 && bad "data is deleted without the right answer" || ok "deleting data needs the right answer"
grep -q "down -v" "$work/docker.log" && bad "down -v was run" || ok "no data was deleted"
[ "$(stat -c %a "$work/local/.env.selfhosted" 2>/dev/null || stat -f %Lp "$work/local/.env.selfhosted")" = 600 ] && ok "only the owner can read the secrets" || bad "others can read the secrets"

run typo --domain not_a_domain && bad "a bad domain is accepted" || ok "a bad domain is refused"
[ -e "$work/typo/.env.selfhosted" ] && bad "a refused install leaves settings behind" || ok "a refused install leaves no settings behind"
run both --domain a.example.com --url https://b.example.com && bad "--domain and --url together" || ok "--domain and --url together are refused"
echo truss_truss_postgres_data >"$work/volumes"; run clash && bad "a name in use is accepted" || { grep -q "Nothing was changed" "$work/clash.log" && ok "a name in use is refused" || bad "no help for a name in use"; }
rm "$work/volumes"; touch "$work/no-docker"; printf '#!/bin/sh\nexit 1\n' >"$work/bin/sudo"; chmod +x "$work/bin/sudo"
run off && bad "Docker is off and it went on" || { grep -q "Docker is not running" "$work/off.log" && ok "says that Docker is not running" || bad "no message when Docker is off"; }
[ "$failed" = 0 ] && echo "All checks passed" || exit 1
