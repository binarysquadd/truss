#!/bin/sh
# Truss one-command self-host installer.
#
#   curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh
#
# On a server, with your own domain and automatic HTTPS:
#   curl -fsSL .../install.sh | sh -s -- --domain truss.example.com
#
# Downloads the Compose file of the latest release into ./truss, generates strong random
# secrets, and brings the full stack up. No repo clone, no manual config. Re-running is
# safe: existing secrets are kept, and images move to that release.
#
# For a second install on the same machine, choose another folder, name and ports:
#   curl -fsSL .../install.sh | TRUSS_DIR=truss2 COMPOSE_PROJECT_NAME=truss2 TRUSS_PORT=3001 TRUSS_OAUTH_PORT=4445 TRUSS_MCP_PORT=8766 sh
set -eu

VERSION="${TRUSS_VERSION:-0.5.0}" # x-release-please-version
REF="v$VERSION"
# The Compose file tagged v0.4.0 maps the wrong dashboard port, so 0.4.0 uses a later one.
if [ "$VERSION" = 0.4.0 ]; then REF=2bf3803c5fbe4fdf6b6f7abb272e6d9b124a49dd; fi
REPO_RAW="https://raw.githubusercontent.com/binarysquadd/truss/$REF"
DIR="${TRUSS_DIR:-truss}"
COMPOSE="docker-compose.selfhosted.yml"
ENVFILE=".env.selfhosted"
DOMAIN="${TRUSS_DOMAIN:-}" URL_OPTION="" EMAIL="" YES=""

say() { printf '\033[0;36m=>\033[0m %s\n' "$1"; }
die() { printf '\033[0;31merror:\033[0m %s\n' "$1" >&2; exit 1; }

usage() {
  cat <<TEXT
Installs or updates Truss in ./$DIR

  --domain NAME   serve on your domain with automatic HTTPS
  --domain auto   no domain? use a free name made from this server's address (sslip.io)
  --url URL       the address people use, when it is a local network address or behind your own proxy
  --email EMAIL   the email of the first admin (default admin@truss.local)
  --yes           do not ask anything, and install Docker if it is missing (Linux)
TEXT
}
while [ $# -gt 0 ]; do
  case "$1" in
    --domain | --url | --email)
      [ $# -gt 1 ] || die "$1 needs a value."
      case "$1" in --domain) DOMAIN=$2 ;; --url) URL_OPTION=${2%/} ;; --email) EMAIL=$2 ;; esac
      shift 2 ;;
    -y | --yes) YES=1; shift ;;
    -h | --help) usage; exit ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
done
[ -z "$DOMAIN" ] || [ -z "$URL_OPTION" ] || die "use --domain or --url, not both."
case "$URL_OPTION" in '' | http://?* | https://?*) ;; *) die "--url must start with http:// or https://" ;; esac
case "$EMAIL" in '' | ?*@?*.?*) ;; *) die "'$EMAIL' is not an email address." ;; esac
case "$EMAIL" in *[!A-Za-z0-9@._+-]*) die "'$EMAIL' is not an email address." ;; esac

# The script itself arrives on standard input, so questions go to the terminal.
ask() {
  ANSWER=
  [ -z "$YES" ] && (: </dev/tty) 2>/dev/null || return 1
  printf '%s' "$1" >/dev/tty
  read -r ANSWER </dev/tty || return 1
}

# ── Preflight ───────────────────────────────────────────────────────────────
command -v curl >/dev/null 2>&1 || die "curl is required."
OS=$(uname -s)
case "$(uname -m)" in x86_64 | amd64 | aarch64 | arm64) ;; *) die "Truss needs a 64-bit Intel, AMD or ARM machine. This one is $(uname -m)." ;; esac

SUDO=
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; fi
if ! command -v docker >/dev/null 2>&1; then
  [ "$OS" = Linux ] || die "Docker is required: https://docs.docker.com/get-docker/"
  if [ -z "$YES" ]; then
    ask "Docker is not installed. Install it now with Docker's own script from get.docker.com? [Y/n] " || die "Docker is required. Run this again with --yes to install it too, or see https://docs.docker.com/engine/install/"
    case "$ANSWER" in '' | [Yy]*) ;; *) die "Docker is required: https://docs.docker.com/engine/install/" ;; esac
  fi
  [ "$(id -u)" = 0 ] || [ -n "$SUDO" ] || die "installing Docker needs root. Run this as root."
  say "Installing Docker"
  DOCKER_SCRIPT=$(curl -fsSL https://get.docker.com) || die "could not download Docker's installer."
  printf '%s\n' "$DOCKER_SCRIPT" | $SUDO sh >/dev/null || die "Docker's installer failed. See https://docs.docker.com/engine/install/"
fi
DOCKER=docker
if ! docker info >/dev/null 2>&1; then
  if [ -n "$SUDO" ] && [ "$OS" = Linux ] && $SUDO docker info >/dev/null 2>&1; then DOCKER="$SUDO docker"
  else die "Docker is not running, or you may not use it."; fi
fi
if $DOCKER compose version >/dev/null 2>&1; then DC="$DOCKER compose"
elif command -v docker-compose >/dev/null 2>&1; then DC="docker-compose"
else die "Docker Compose v2 is required: https://docs.docker.com/compose/install/"; fi

gen() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}
busy() {
  if command -v ss >/dev/null 2>&1; then ss -ltnH 2>/dev/null | awk '{print $4}' | grep -q ":$1\$"
  elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  else return 1; fi
}

NEW=
[ -f "$DIR/$ENVFILE" ] || NEW=1

if [ -n "$NEW" ]; then
  MEMORY=$($DOCKER info --format '{{.MemTotal}}' 2>/dev/null || echo 0)
  if [ "$MEMORY" -gt 0 ] && [ "$MEMORY" -lt 3500000000 ]; then say "This machine gives Docker $((MEMORY / 1048576)) MB of memory. Truss runs best with 4 GB."; fi
  DISK=$(df -Pk . | awk 'NR==2 {print $4}')
  if [ "$DISK" -lt 10000000 ]; then say "Only $((DISK / 1048576)) GB of disk space is free here. The images need a few GB, and your data comes on top."; fi

  # Someone on a server needs an address to open. Someone on their own computer has localhost.
  if [ -z "$DOMAIN$URL_OPTION" ] && [ -n "${SSH_CONNECTION:-}" ]; then
    if ask "Domain for this server (press Enter for a free sslip.io name, or type local to skip HTTPS): "; then
      case "$ANSWER" in '') DOMAIN=auto ;; local) ;; *) DOMAIN=$ANSWER ;; esac
    fi
  fi
  PORTS="${TRUSS_PORT:-3000} ${TRUSS_OAUTH_PORT:-4444} ${TRUSS_MCP_PORT:-8765}"
  [ -z "$DOMAIN" ] || PORTS="$PORTS 80 443"
  for p in $PORTS; do
    busy "$p" || continue
    case "$p" in
      80 | 443) die "port $p is in use, and automatic HTTPS needs it. Stop the other web server, or keep it as your proxy: use --url https://your-domain and send it to port ${TRUSS_PORT:-3000}." ;;
      *) die "port $p is in use. Choose others, for example: TRUSS_PORT=3001 TRUSS_OAUTH_PORT=4445 TRUSS_MCP_PORT=8766" ;;
    esac
  done
fi

mkdir -p "$DIR"
cd "$DIR"
ADMIN_PASSWORD=

say "Downloading Truss $VERSION"
curl -fsSL "$REPO_RAW/$COMPOSE" -o "$COMPOSE.new"
sed "s|\(ghcr.io/binarysquadd/truss-[a-z]*\):latest|\1:$VERSION|" "$COMPOSE.new" > "$COMPOSE"
rm "$COMPOSE.new"

# Releases before this command existed do not have it.
if curl -fsSL "$REPO_RAW/selfhosted/truss" -o truss.new 2>/dev/null; then chmod +x truss.new; mv truss.new truss; else rm -f truss.new; fi

# ── Secrets: generate once, then reuse on re-run ──────────────────────────────
if [ -z "$NEW" ]; then
  say "Reusing existing $ENVFILE (delete it to regenerate secrets)"
else
  # New secrets cannot open the data of an install that is already there, so stop before mixing them.
  PROJECT="${COMPOSE_PROJECT_NAME:-truss}"
  if ! VOLUMES=$($DOCKER volume ls -q); then die "Docker is not running, or you may not use it."; fi
  if printf '%s\n' "$VOLUMES" | grep -qx "${PROJECT}_truss_postgres_data"; then
    die "this machine already has the data of a Truss install named '$PROJECT'. Nothing was changed.
  To update that install, run this again from the folder that contains its '$DIR' folder.
  If its $ENVFILE is lost, restore it from your backup: the data cannot be opened without it.
  To add a second install, give it its own folder, name and ports:
    TRUSS_DIR=truss2 COMPOSE_PROJECT_NAME=truss2 TRUSS_PORT=3001 TRUSS_OAUTH_PORT=4445 TRUSS_MCP_PORT=8766"
  fi
  say "Generating secrets into $ENVFILE"
  ADMIN_PASSWORD=$(gen 12)
  # Only you can read the file.
  (umask 077; cat > "$ENVFILE") <<EOF
# Generated by install.sh. Keep this file safe and backed up.
# ENCRYPTION_KEY in particular is unrecoverable: lose it and saved connection
# passwords cannot be decrypted.
COMPOSE_PROJECT_NAME=$PROJECT
# Starts the MCP server, so AI agents can connect at <public URL>/mcp. Remove the line to leave it out.
COMPOSE_PROFILES=mcp
# Address the ports listen on. 127.0.0.1 = this machine only.
TRUSS_BIND=${TRUSS_BIND:-127.0.0.1}
TRUSS_PORT=${TRUSS_PORT:-3000}
TRUSS_OAUTH_PORT=${TRUSS_OAUTH_PORT:-4444}
TRUSS_MCP_PORT=${TRUSS_MCP_PORT:-8765}
# Postgres with pgvector. Never change the image on a database that has data.
TRUSS_POSTGRES_IMAGE=pgvector/pgvector:0.8.7-pg16-bookworm
DB_PASSWORD=$(gen 16)
STORAGE_ACCESS_KEY=truss-$(gen 6)
STORAGE_SECRET_KEY=$(gen 20)
VALKEY_PASSWORD=$(gen 16)
ENCRYPTION_KEY=$(gen 32)
KRATOS_COOKIE_SECRET=$(gen 16)
KRATOS_CIPHER_SECRET=$(gen 16)
HYDRA_SECRETS_SYSTEM=$(gen 16)
TRUSS_BOOTSTRAP_ADMIN_EMAIL=${EMAIL:-admin@truss.local}
# The first password of the admin account. Changing it here later has no effect.
TRUSS_BOOTSTRAP_ADMIN_PASSWORD=$ADMIN_PASSWORD
TRUSS_PUBLIC_URL=${URL_OPTION:-http://localhost:${TRUSS_PORT:-3000}}
# true lets anyone who can reach the console create an account. false: invited people only.
TRUSS_ALLOW_SIGNUP=false
EOF
fi

if [ -n "$NEW" ]; then
  # Your own proxy adds one hop. A plain http address is for other machines on your network.
  case "$URL_OPTION" in
    https://*) printf 'TRUST_PROXY_HOPS=2\nTRUSS_DOMAIN=%s\n' "$(printf '%s' "${URL_OPTION#https://}" | sed 's|[:/].*||')" >> "$ENVFILE" ;;
    http://localhost* | '') ;;
    http://*) [ -n "${TRUSS_BIND:-}" ] || { sed 's/^TRUSS_BIND=.*/TRUSS_BIND=0.0.0.0/' "$ENVFILE" > "$ENVFILE.new"; cat "$ENVFILE.new" > "$ENVFILE"; rm "$ENVFILE.new"; } ;;
  esac
elif [ -n "$URL_OPTION$EMAIL" ]; then say "--url and --email only count for a new install. Your settings are unchanged."; fi
if [ -n "$DOMAIN" ]; then
  [ -x ./truss ] || die "Truss $VERSION has no built-in HTTPS. Install a newer release."
  # Nothing has started yet, so a mistyped name leaves no half-made install behind.
  ./truss configure "$DOMAIN" || { [ -z "$NEW" ] || rm -f "$ENVFILE"; exit 1; }
fi

# The env file decides, not variables left over in this shell.
unset COMPOSE_PROJECT_NAME COMPOSE_PROFILES TRUSS_BIND TRUSS_PORT TRUSS_OAUTH_PORT TRUSS_MCP_PORT TRUSS_DOMAIN
URL=$(sed -n 's/^TRUSS_PUBLIC_URL=//p' "$ENVFILE" | tail -1)
ADMIN_EMAIL=$(sed -n 's/^TRUSS_BOOTSTRAP_ADMIN_EMAIL=//p' "$ENVFILE" | tail -1)

say "Pulling images and starting (the first run downloads a few GB)"
$DC -f "$COMPOSE" --env-file "$ENVFILE" up -d
if [ -x ./truss ]; then ./truss wait; fi

if [ -n "$ADMIN_PASSWORD" ]; then
  LOGIN="  Login:      ${ADMIN_EMAIL:-admin@truss.local}
  Password:   $ADMIN_PASSWORD   (also in $DIR/$ENVFILE)

Change the password after your first login under Settings -> Account."
else
  LOGIN="
Your accounts and passwords are unchanged."
fi

# Installs from before the MCP server was on by default do not have it.
if grep -q '^COMPOSE_PROFILES=.*mcp' "$ENVFILE"; then AGENTS="${URL:-http://localhost:3000}/mcp"
else AGENTS="off. Add COMPOSE_PROFILES=mcp to $DIR/$ENVFILE and run this again to turn it on"; fi

HELP="Stop with:  (cd $DIR && $DC -f $COMPOSE --env-file $ENVFILE down)"
READY="Truss is starting. Give it a minute to migrate and become healthy."
if [ -x ./truss ]; then
  READY="Truss is running."
  HELP="Everyday commands, run in $(pwd):
  ./truss status      what is running
  ./truss backup      save everything in one file
  ./truss update      move to the newest release
  ./truss domain      serve on your own domain with HTTPS
  ./truss help        all commands"
  case "${SSH_CONNECTION:-} $URL" in
    [0-9a-fA-F]*" http://localhost"*) HELP="To open it from your own computer, run this there, then open $URL:
  ssh -L ${URL##*:}:localhost:${URL##*:} $(id -un)@$(echo "$SSH_CONNECTION" | awk '{print $3}')

$HELP" ;;
  esac
fi

cat <<EOF

$READY

  Dashboard:  ${URL:-http://localhost:3000}
  AI agents:  $AGENTS
$LOGIN

$HELP

Docs: https://docs.truss.binarysquad.org/getting-started/self-hosting/
EOF
