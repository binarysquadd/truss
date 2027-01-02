# Install Truss

Three ways to run it, all from the same signed images. You do not need to clone this repository.

| | Best for |
|---|---|
| [Docker Compose](#docker-compose) | One machine, or trying it out |
| [Helm chart](#kubernetes-with-helm) | A Kubernetes cluster, everything included |
| [Operator](#kubernetes-with-the-operator) | Highly available Postgres, or several installs |

The [docs site](https://docs.truss.binarysquad.org/getting-started/self-hosting/) goes deeper, and
lists [every setting](https://docs.truss.binarysquad.org/getting-started/configuration/).

## Docker Compose

You need a Linux server with about 4 GB of memory, on Intel, AMD or ARM. The installer adds Docker if it is
missing. For a public address, point a domain at the server, open ports 80 and 443, and run:

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh -s -- --domain app.example.com
```

The certificate is automatic. Without a domain, `--domain auto` uses a free sslip.io name. On your own
computer, leave the option out and open `http://localhost:3000`:

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh
```

This creates a `truss` folder with strong secrets in `.env.selfhosted`, starts everything, waits until it
answers and shows your login. It installs the latest release. Running it again moves you to the newest one
and keeps your secrets.

Behind your own proxy, use `--url https://app.example.com` and send that name to `127.0.0.1:3000`.

For a second install on the same machine, give it its own folder, name and ports. The installer stops
if the name is already in use.

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh |
  TRUSS_DIR=truss2 COMPOSE_PROJECT_NAME=truss2 TRUSS_PORT=3001 TRUSS_OAUTH_PORT=4445 TRUSS_MCP_PORT=8766 sh
```

Without the installer, set `COMPOSE_PROJECT_NAME`, `TRUSS_PORT`, `TRUSS_OAUTH_PORT`,
`TRUSS_MCP_PORT` and `TRUSS_PUBLIC_URL` in the second env file. Never change the name of an install that has data: it would
start empty.

For day-to-day commands, backups and a reverse proxy, see
[selfhosted/README.md](../selfhosted/README.md).

## Kubernetes with Helm

<!-- x-release-please-start-version -->
```bash
helm install truss oci://ghcr.io/binarysquadd/charts/truss --version 0.5.0 \
  -n truss --create-namespace --set allowSignup=false

kubectl -n truss port-forward svc/truss-dashboard 3000:8080   # http://localhost:3000
```
<!-- x-release-please-end -->

Secrets you leave empty are generated on the first install and kept across upgrades. For a real
address, set `publicUrl` and `corsAllowedOrigins`, and put TLS in front. All options are in
[charts/truss/values.yaml](../charts/truss/values.yaml). The chart always runs its own Postgres. To use
one you already have, install with the operator.

**Upgrade.** Take a backup, then repeat your install command with `helm upgrade` in place of
`helm install`, the new `--version` and the same `--set` options (or `--reuse-values`). To go back, use
`helm rollback truss -n truss`. From 0.5.0 or older, end the old sessions once, because signing out did
not end them on the server:

```bash
kubectl -n truss exec truss-postgres-0 -- psql -U truss -c 'UPDATE sessions SET active = false'
```

**Uninstall.** `helm uninstall truss -n truss` keeps the database, files, backups and secrets, and
installing again with the same name and namespace picks them up. The secrets and files are only kept
once you run a version after 0.5.0, so upgrade before you uninstall. To delete everything, delete the
namespace.

## Kubernetes with the operator

You describe the install in a `TrussInstance`, and the operator keeps the cluster matching it. It
needs [cert-manager](https://cert-manager.io), plus [CloudNativePG](https://cloudnative-pg.io) if it
should run Postgres for you. Authentication, permissions and OAuth2 (Ory) are services you provide.

<!-- x-release-please-start-version -->
```bash
kubectl apply -f https://github.com/binarysquadd/truss/releases/download/v0.5.0/install.yaml
kubectl create namespace truss
kubectl apply -f - <<'EOF'
apiVersion: apps.truss.binarysquad.org/v1beta1
kind: TrussInstance
metadata: { name: truss, namespace: truss }
spec:
  version: "0.5.0"
  host: truss.example.com
  scaling: { profile: small }    # small, medium or large
  dependencies:
    postgres: { mode: managed }  # or: { mode: byo, existingSecret: <secret with database-url> }
EOF
```
<!-- x-release-please-end -->

For sign-in, add the address of your Kratos under `dependencies.ory.endpoints.kratos`, and
`KRATOS_ADMIN_URL` and `TRUSS_BOOTSTRAP_ADMIN_PASSWORD` under
`components.api.podTemplate.spec.containers[].env`, for the container `api`.

**Upgrade.** Apply the `install.yaml` of the new release, then set `spec.version` of each instance. The
operator migrates the database first, and changes the running version only if that worked.

## Your first sign-in

On first start Truss creates one admin, `admin@truss.local`. To read its password:

```bash
# Installed with install.sh: it was shown at the end, and is in the env file
cd truss && ./truss password
# Compose, without a password in the env file
docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted exec truss-api cat backups/initial-admin-password
# Helm
kubectl -n truss get secret truss-secrets -o jsonpath='{.data.bootstrap-admin-password}' | base64 -d
```

With the operator, set `TRUSS_BOOTSTRAP_ADMIN_PASSWORD` from a Secret under
`podTemplate.spec.containers[].env`, for the container `api`, before the first start.

Change it under **Settings → Account**. To choose the password yourself, set
`TRUSS_BOOTSTRAP_ADMIN_PASSWORD` (`secrets.bootstrapAdminPassword` in Helm) before the first start. To
skip the admin and register the first person yourself, set `TRUSS_BOOTSTRAP_ADMIN=false`, and leave
sign-up on until you have.

## Monitoring (optional)

Nothing is sent anywhere until you ask. You can connect what you already use, or start the included
Grafana stack. The [observability guide](https://docs.truss.binarysquad.org/guides/observability/)
has steps for Grafana Cloud, VictoriaMetrics, Datadog and Prometheus.

## Before you go live

- **Decide who may sign up.** Each account gets its own database. The installer, the env template and the
  Helm command above turn sign-up off, so you invite people under **Settings → Organizations**. It
  stays on for installs made before this setting existed: set `TRUSS_ALLOW_SIGNUP=false`
  (`allowSignup: false` in Helm) to close it.
- **Back up `ENCRYPTION_KEY`.** It protects saved connection passwords. If it is lost, they cannot
  be recovered.
- **Set `CORS_ALLOWED_ORIGINS`** if the console and API have different addresses. Other origins are
  refused.
- **Choose your admins.** Database roles, migrations, backups and authorization rules need an admin.
  Put their identity ids in `TRUSS_ADMIN_IDENTITY_IDS`, separated by commas.
- **Use HTTPS.** With Docker Compose: `./truss domain app.example.com`. Elsewhere, put TLS in front and set
  `TRUSS_PUBLIC_URL` to the public https address.
- **Turn on scheduled backups**, copy them to another machine, and try restoring one.
- **Set up email** (`SMTP_*` in `.env.selfhosted`, `smtp.*` in Helm). Password recovery needs it. Without
  it, the console says that email is not configured.
