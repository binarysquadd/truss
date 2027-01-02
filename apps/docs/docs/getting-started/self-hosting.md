---
title: Self-Hosting
description: "Run Truss with Docker Compose, the Helm chart or the Kubernetes operator, sign in as the first admin, and harden it before you expose it."
---

The [Quickstart](quickstart.md) gets a single instance running in one command. This page is
the production view: the **three ways to run Truss**. Docker Compose for one server, the
Helm chart for Kubernetes, and the operator for declarative / fleet management, plus the
first-login flow and the hardening you should do before exposing it to the internet.

None of these paths needs a repo clone. All pull the published (cosign-signed)
`ghcr.io/binarysquadd/truss-*` images. Compose and Helm bring up the full stack: the API, the dashboard,
Postgres, the Ory services (Kratos, Keto, Hydra, Oathkeeper), RustFS, flagd, and Valkey. With the
operator you bring your own Ory services. The
current release is **v{{ truss_version }}**.

## Docker Compose

For a single server. The installer downloads the Compose file, makes the secrets and starts everything:

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh -s -- --domain app.example.com
```

The [Quickstart](quickstart.md) explains its options, and how to do the same by hand.

### Everyday commands

The `truss` folder holds a small command for the work that comes later:

| Command | What it does |
|---|---|
| `./truss status` | Shows what is running |
| `./truss logs [service]` | Follows the logs |
| `./truss domain NAME` | Serves on a domain with automatic HTTPS. `auto` uses a free name, `off` goes back to localhost |
| `./truss gateway NAME` | Serves the [API gateway](../guides/gateway.md) on a second domain name |
| `./truss set NAME=value` | Changes settings in the env file and applies them |
| `./truss backup` | Saves the database, files and secrets in one file |
| `./truss restore FILE` | Replaces everything with a backup |
| `./truss update` | Backs up, then moves to the newest release |
| `./truss uninstall` | Removes the containers and keeps the data |
| `./truss compose ...` | Runs any Docker Compose command |

### Turn on email

Password recovery and invitations need an SMTP service:

```bash
./truss set SMTP_HOST=smtp.example.com SMTP_PORT=587 SMTP_USER=me SMTP_PASS=secret SMTP_FROM=noreply@example.com
```

### Let your website call the API

A site on another address needs permission, and Truss needs HTTPS for it:

```bash
./truss set CORS_ALLOWED_ORIGINS=https://www.example.com
```

### Behind your own proxy

If nginx, Traefik or another web server already uses ports 80 and 443, install with
`--url https://app.example.com` and send that name to `http://127.0.0.1:3000`. With the built-in HTTPS
or `--url https://...`, `TRUST_PROXY_HOPS=2` is set for you.

### More than one install

For a second install on the same machine, set `COMPOSE_PROJECT_NAME`, `TRUSS_PORT`, `TRUSS_OAUTH_PORT`,
`TRUSS_MCP_PORT` and `TRUSS_PUBLIC_URL` in its env file. Two installs with the same name share containers and data
volumes. Never change the name of an install that has data: it would start empty.

New installs also start the MCP server, so an AI agent can connect at `/mcp` on your dashboard's
address and you approve it in the browser. See the [MCP guide](../guides/mcp.md). To leave it out,
remove `COMPOSE_PROFILES=mcp` from `.env.selfhosted`. Older installs do not have that line: add it to turn the
server on.

By default the Compose file uses the published `ghcr.io/binarysquadd/truss-*` images. To build
from source instead, clone the repo and uncomment the `build:` blocks in the file.

## Kubernetes (Helm)

The chart is published (and cosign-signed) as an OCI artifact, so one `helm install` pulls it
directly. No operator, no clone. Secrets you leave unset are **auto-generated on first install
and reused across upgrades**, so a bare install just works:

```bash
helm install truss oci://ghcr.io/binarysquadd/charts/truss --version {{ truss_version }} \
  -n truss --create-namespace --set allowSignup=false

kubectl -n truss port-forward svc/truss-dashboard 3000:8080   # → http://localhost:3000
```

!!! note

    Pin a chart version in production (see the [Releases page](https://github.com/binarysquadd/truss/releases))
    rather than tracking the newest.

Bring your own secrets with `--set secrets.encryptionKey=…` (or from an external secret manager);
any left blank are generated. Images are pinned in the chart and overridable via `images.*`. For
production set `publicUrl` + `corsAllowedOrigins` and front it with TLS. Toggle optional components
with their flags (e.g. `--set mcp.enabled=false`), and turn on the bundled observability
stack (Grafana / Prometheus / Loki / Tempo) with `--set observability.backends.enabled=true`.

## Kubernetes (Operator)

The operator is the declarative, fleet-friendly path: you apply a `TrussInstance` custom resource
and a controller reconciles it to match: healing drift, reporting status conditions,
and (optionally) adding a `ServiceMonitor`, alerts and a Grafana dashboard for your monitoring.

It manages the **app tier** (API + dashboard) and, when you ask for it, the **data services**: managed Postgres with HA via [CloudNativePG](https://cloudnative-pg.io) (the `medium` /
`large` profiles run 3 instances), plus managed RustFS, Valkey, and flagd, a pre-roll migration
Job, and scheduled backups with [point-in-time recovery](../guides/point-in-time-recovery.md). It does not install the Ory
services: point it at ones you already run. Each data service **defaults to `managed`** (the operator
provisions it); set `mode: byo` + an `existingSecret` to point at your own instead. The operator
also runs itself HA (2 replicas + leader election) and serves a `v1beta1` API alongside `v1alpha1`
through a conversion webhook.

!!! warning "Prerequisites"

    The operator needs [**cert-manager**](https://cert-manager.io) installed. It serves the
    validating/defaulting admission and conversion webhooks over TLS. For `postgres.mode: managed`
    you also need the [**CloudNativePG**](https://cloudnative-pg.io) operator. For its backups, also
    install the [**Barman Cloud plugin**](https://cloudnative-pg.io/plugin-barman-cloud/docs/installation/).

Install the controller + CRDs from the release bundle, then apply an instance:

```bash
kubectl apply -f https://github.com/binarysquadd/truss/releases/download/v{{ truss_version }}/install.yaml
kubectl create namespace truss

kubectl apply -f - <<'EOF'
apiVersion: apps.truss.binarysquad.org/v1beta1   # v1alpha1 is still served via the conversion webhook
kind: TrussInstance
metadata: { name: truss, namespace: truss }
spec:
  version: "{{ truss_version }}"
  host: truss.example.com        # required when ingress.enabled (v1alpha1 calls this publicURL)
  scaling: { profile: small }    # small | medium | large
  dependencies:
    postgres: { mode: managed }  # operator provisions a CloudNativePG cluster
    storage:  { mode: managed }  # RustFS
    cache:    { mode: managed }  # Valkey
    flags:    { mode: managed }  # flagd
  observability:
    serviceMonitor: true         # created only if the Prometheus-operator CRDs exist
    prometheusRule: true
    grafanaDashboard: true
    otlpEndpoint: http://otel-collector.monitoring:4318   # optional: push traces/metrics/logs
EOF

kubectl -n truss get trussinstance truss -o jsonpath='{.status.phase}'   # → Ready
```

To bring your own Postgres instead, create a Secret with a `database-url` key and set
`postgres: { mode: byo, existingSecret: <name> }`.

!!! tip

    The operator **integrates** with your cluster's observability stack (emits the monitoring CRs,
    injects the OTLP endpoint); it does not bundle Grafana/Loki/Tempo itself. Use the Helm chart's
    `observability.backends.enabled` if you want an in-cluster stack, or point `otlpEndpoint` at your
    own collector.

## First login

On first boot, with no account yet, Truss seeds a default admin so you can sign in
immediately, the same way Grafana and Argo CD do. It only ever runs when the identity store
is empty, so it never overwrites real users.

- **Email:** `admin@truss.local` (override with `TRUSS_BOOTSTRAP_ADMIN_EMAIL`).
- **Password:** set `TRUSS_BOOTSTRAP_ADMIN_PASSWORD` for a known value, or leave it blank and
    a random one is generated. To read it:

    ```bash
    # Installed with install.sh: it was shown at the end, and is in the env file
    cd truss && ./truss password
    # Compose, without a password in the env file
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted exec truss-api cat backups/initial-admin-password
    # Helm
    kubectl -n truss get secret truss-secrets -o jsonpath='{.data.bootstrap-admin-password}' | base64 -d
    ```

    With the operator, set it from a Secret under `podTemplate.spec.containers[].env` for the
    container `api`.

Change it right after logging in under **Settings → Account → Change Password**. To opt out
entirely, set `TRUSS_BOOTSTRAP_ADMIN=false` and register the first user yourself, with sign-up still on.

See [Configuration](configuration.md) for the full list of environment variables.

## Hardening (read before exposing to the internet)

!!! warning "On Docker Compose"

    The Compose file does not pass `KRATOS_OIDC_PROVIDERS` to the API. Setting it in `.env.selfhosted`
    alone has no effect. Add it under `truss-api` → `environment` in the Compose file.

- **`TRUSS_ALLOW_SIGNUP`**: `false` (`allowSignup: false` in Helm) stops strangers from creating
    accounts. New installs made with the steps above have it off. Older installs keep sign-up on
    until you change it. See [Sign-up](configuration.md#sign-up).
- **`CORS_ALLOWED_ORIGINS`**: set to your dashboard origin(s). Only needed when the
    browser app and the API are on different addresses. The default install uses one address.
- **`ENCRYPTION_KEY`**: a random 32+ char string used to encrypt saved connection passwords.
    **If you lose it, those are unrecoverable.** The Helm chart and operator auto-generate and
    persist it (in the `truss-secrets` Secret); on Compose you set it yourself. Either way, back it
    up: and note the app refuses to start in production with a placeholder (`change-me…`) value.
- **`COOKIE_SECURE`**: the session cookie is marked `Secure` only when you serve over HTTPS.
    Serving over plain HTTP keeps it off so the cookie is not dropped; set `COOKIE_SECURE=true`
    behind an HTTPS-terminating proxy the API cannot detect.
- **`TRUSS_ADMIN_IDENTITY_IDS`**: admin-only features (DB roles, migrations, backups, authz
    rules) are gated. Grant admin by setting this to your Kratos identity ID(s), comma-separated.
- Use HTTPS, run `./truss backup` on a schedule, and keep a copy of the backups on another machine.
