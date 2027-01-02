---
title: Configuration
description: "Every environment variable the Truss API server reads, with defaults: database, sign-in, permissions, OAuth2, storage, cache and monitoring."
---

All configuration is via environment variables in the repo-root `.env` (the API loads it from the project root). For local development, copy `.env.example` to `.env`. For a self-hosted deployment, copy `.env.selfhosted.example` to `.env.selfhosted` and pass it with `--env-file .env.selfhosted`.

## Required

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://postgres:postgres@localhost:5432/postgres` |
| `DB_POOL_SIZE` | Most connections the API keeps open for each account's database | `5` |

For local development, a database is enough. In production also set `ENCRYPTION_KEY`, a random value
of 32 or more characters: the API refuses to start with a placeholder. The Compose file needs more
secrets, and `.env.selfhosted.example` lists them.

## Docker Compose only

Change these with `./truss set NAME=value`, which also applies them. `./truss domain` sets the address,
HTTPS and proxy settings together.

| Variable | Description | Default |
|----------|-------------|---------|
| `TRUSS_PUBLIC_URL` | The address people open | `http://localhost:3000` |
| `TRUSS_DOMAIN` | Host name for the certificate and for passkeys | `localhost` |
| `TRUSS_GATEWAY_DOMAIN` | Second host name, for the API gateway | (none) |
| `TRUSS_BIND` | Address the ports listen on. New installs use `127.0.0.1`, this machine only | `0.0.0.0` |
| `TRUSS_PORT`, `TRUSS_OAUTH_PORT`, `TRUSS_MCP_PORT` | Ports of the dashboard, OAuth2 and MCP | `3000`, `4444`, `8765` |
| `TRUSS_FLAGD_PORT`, `TRUSS_GATEWAY_PORT` | Ports of flagd and the gateway, on this machine only | any free port |
| `COMPOSE_PROFILES` | Optional parts to start: `mcp`, `https` | (none) |
| `TRUSS_POSTGRES_IMAGE` | Postgres image, set once when installing. Never change it on existing data | `postgres:16-alpine` |

## API Server

| Variable | Description | Default |
|----------|-------------|---------|
| `API_PORT` | Port the Express server listens on | `8787` |
| `QUERY_TIMEOUT_MS` | Max query execution time (ms) | `10000` |
| `SQL_MAX_ROWS` | Max rows returned by the SQL workbench | `200` |

## Request limits

Limits are per minute and kept in memory by each API process. Over the limit, the API answers `429`
with a `Retry-After` header. The console waits and keeps you signed in.

| Variable | Applies to | Default |
|----------|------------|---------|
| `TRUSS_RATE_LIMIT_CONSOLE` | `/api/*`, for each signed-in user | `1000` |
| `TRUSS_RATE_LIMIT_DATA` | `/v1/*`, for each valid API key and address | `3000` |
| `TRUSS_RATE_LIMIT_ANONYMOUS` | Both, for each address without a valid session or key. This includes sign-in attempts | `200` |
| `TRUST_PROXY_HOPS` | How many proxies are in front of the API | `1` |

`0` turns a limit off. Sign-up, password recovery, queries in the SQL workbench, snapshots, branches
and webhook tests are also limited to 30 a minute, whatever these settings say.

The dashboard container is one proxy. If you put your own in front of it, set `TRUST_PROXY_HOPS=2`,
otherwise all visitors count as one address. Do not set it higher than the real number: visitors
could then fake their address.

## Authentication (Ory Kratos)

Required for user authentication. Without these, the dashboard runs in dev mode (no login required).

| Variable | Description | Default |
|----------|-------------|---------|
| `KRATOS_PUBLIC_URL` | Kratos public API | `http://localhost:4433` |
| `KRATOS_ADMIN_URL` | Kratos admin API | `http://localhost:4434` |
| `KRATOS_ADMIN_TOKEN` | Bearer token for the Kratos admin proxy | (none) |
| `KRATOS_IDENTITY_SCHEMA_ID` | Identity schema to use for new users | `default` |
| `KRATOS_COURIER_SECRET` | Shared with Kratos so it can send its emails through Truss. The Compose file and Helm chart set it | (none) |
| `TRUSS_AUTH_REQUIRED` | Require authentication for dashboard. Set `false` for local dev to skip login. Production (`NODE_ENV=production`) always forces auth on regardless of this value. | `true` |
| `TRUSS_ADMIN_IDENTITY_IDS` | Comma-separated Kratos identity UUIDs for admin access | (none) |
| `TRUSS_ALLOW_SIGNUP` | Let anyone who can reach the console create an account. See [Sign-up](#sign-up) | `true` |
| `TRUSS_BOOTSTRAP_ADMIN` | Seed a default admin on first boot (set `false` to disable) | `true` |
| `TRUSS_BOOTSTRAP_ADMIN_EMAIL` | Email for the seeded first-boot admin | `admin@truss.local` |
| `TRUSS_BOOTSTRAP_ADMIN_PASSWORD` | Password for the seeded admin. When empty, a random one is written to `backups/initial-admin-password` in the API container | (none) |

### Sign-up

Everyone who signs up gets their own database and API keys. With `TRUSS_ALLOW_SIGNUP=false`:

- The sign-in page has no sign-up link, and the API and Kratos both refuse registrations, including a
    first sign-in through a social login.
- People with an account can still invite others, under **Settings → Organizations**. The invitation
    link lets that one email address create an account for 7 days.
- The first-boot admin is still created, and existing accounts keep working.

The variable is `true` when not set, so an upgrade changes nothing. `install.sh`,
`.env.selfhosted.example` and the documented Helm command set it to `false` for new installs.

The bundled Compose file and Helm chart also pass the setting to Kratos. If you run Kratos yourself, for
example with the operator, set `selfservice.flows.registration.enabled: false` there too. The API logs
a warning on start when the two disagree.

### First-boot admin

When Kratos is configured and `TRUSS_BOOTSTRAP_ADMIN` is not `false`, Truss seeds a default
admin on startup so you can log in immediately, the same way Grafana and Argo CD do.
This only ever runs when no identity exists yet, so it never overwrites real users.

- **Email:** `admin@truss.local` (override with `TRUSS_BOOTSTRAP_ADMIN_EMAIL`).
- **Password:** if you set `TRUSS_BOOTSTRAP_ADMIN_PASSWORD`, that value is used. If you
    leave it blank, a random one is written to a file that only the API can read. It is never logged.
    `install.sh` and the Helm chart generate one for you:

    ```bash
    # Installed with install.sh: it was shown at the end, and is in the env file
    grep ADMIN_PASSWORD truss/.env.selfhosted
    # Compose, without a password in the env file
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted exec truss-api cat backups/initial-admin-password
    # Helm
    kubectl -n truss get secret truss-secrets -o jsonpath='{.data.bootstrap-admin-password}' | base64 -d
    ```

The seeded account has full admin rights. **Change the password right after your first
login** in the dashboard under **Settings → Account → Change Password** (which runs the
Ory Kratos self-service settings flow). To opt out of seeding entirely, set
`TRUSS_BOOTSTRAP_ADMIN=false` and create your first user via the normal registration screen, which
needs `TRUSS_ALLOW_SIGNUP=true` until you have.

## Email

Used for verification, recovery, invitation and notification emails. An administrator can set the
same values in the console under **Settings > General**; when `SMTP_HOST` is set, the variables win.
The console only accepts public mail servers, so set one on a private network here.

| Variable | Description | Default |
|----------|-------------|---------|
| `SMTP_HOST` | Mail server. Without one, no email is sent | (none) |
| `SMTP_PORT` | `465` uses TLS, other ports STARTTLS | `587` |
| `SMTP_USER`, `SMTP_PASS` | Sign-in for the mail server | (none) |
| `SMTP_FROM` | Address emails are sent from | (none) |
| `SMTP_STARTTLS` | `false` for a mail server without TLS on a private network | `true` |

## Authorization (Ory Keto)

Required for relation-based access control (ReBAC).

| Variable | Description | Default |
|----------|-------------|---------|
| `KETO_READ_URL` | Keto read API | `http://localhost:4466` |
| `KETO_WRITE_URL` | Keto write API | `http://localhost:4467` |
| `KETO_ADMIN_TOKEN` | Bearer token for the Keto admin proxy | (none) |

## OAuth2 / OIDC (Ory Hydra)

Required for OAuth2 client management and token issuance.

| Variable | Description | Default |
|----------|-------------|---------|
| `HYDRA_PUBLIC_URL` | Hydra public API (OAuth2 endpoints) | `http://localhost:4444` |
| `HYDRA_ADMIN_URL` | Hydra admin API (client management) | `http://localhost:4445` |
| `HYDRA_ADMIN_TOKEN` | Bearer token for the Hydra admin proxy | (none) |

## API Gateway (Ory Oathkeeper)

Required for the API gateway / reverse proxy features.

| Variable | Description | Default |
|----------|-------------|---------|
| `OATHKEEPER_PROXY_URL` | Oathkeeper proxy endpoint | `http://localhost:4455` |
| `OATHKEEPER_ADMIN_URL` | Oathkeeper admin API | `http://localhost:4456` |
| `OATHKEEPER_ADMIN_TOKEN` | Bearer token for the Oathkeeper admin proxy | (none) |
| `OATHKEEPER_RULES_PATH` | File that Truss writes the rules to and Oathkeeper reads. Set in Docker Compose | (none) |
| `GATEWAY_ALLOWED_UPSTREAMS` | Private addresses that rules may forward to, as `host:port`, separated by commas | (none) |

## Queues and webhooks { #queues-and-webhooks }

[Queues](../guides/queues.md) and [webhooks](../guides/webhooks.md) need no setup. They refuse to call private addresses.

| Variable | Description | Default |
|----------|-------------|---------|
| `DELIVERY_ALLOWED_HOSTS` | Private addresses they may call, as `host:port`, separated by commas. Helm: `api.deliveryAllowedHosts` | (none) |

## Storage (RustFS / S3)

Required for file storage features.

| Variable | Description | Default |
|----------|-------------|---------|
| `STORAGE_S3_ENDPOINT` | S3-compatible endpoint URL | `http://localhost:9000` |
| `STORAGE_PUBLIC_URL` | Address browsers can reach storage on. Leave empty to serve signed links through the API | _(empty)_ |
| `STORAGE_CONSOLE_URL` | RustFS web console URL | `http://localhost:9001` |
| `STORAGE_ACCESS_KEY` | S3 access key | `rustfsadmin` |
| `STORAGE_SECRET_KEY` | S3 secret key | `rustfsadmin` |
| `STORAGE_REGION` | S3 region | `us-east-1` |
| `STORAGE_FORCE_PATH_STYLE` | Use path-style S3 URLs (required for RustFS) | `true` |

## Cache / KV (Valkey)

Optional. Powers the Cache / KV panel (keyspace browser, stats, developer views).
Valkey is Redis-compatible, so an existing Redis also works. Without these, the
Cache panel reports "not configured" and the rest of Truss runs normally.

| Variable | Description | Default |
|----------|-------------|---------|
| `VALKEY_HOST` | Valkey/Redis hostname | `localhost` |
| `VALKEY_PORT` | Valkey/Redis port | `6379` |
| `VALKEY_PASSWORD` | `requirepass` value (blank = no auth) | (none) |
| `VALKEY_URL` | Full `redis://` URL, overrides host/port/password | (none) |

`VALKEY_PASSWORD` is the cache service's own auth and is unrelated to the dashboard
login. The bundled Compose and Helm setups generate it for you.

## Feature Flags (flagd)

Optional. Powers the Feature Flags panel, which evaluates flags against a
[flagd](https://flagd.dev) instance. Without these, Truss falls back to the default flagd
address (`localhost:8013`); if nothing is running there the panel reports it as unreachable
and the rest of Truss runs normally.

| Variable | Description | Default |
|----------|-------------|---------|
| `FLAGD_HOST` | flagd hostname | `localhost` |
| `FLAGD_PORT` | flagd port (gRPC/HTTP evaluation API) | `8013` |
| `FLAGD_CONFIG_PATH` | File that Truss writes the flags to and flagd reads. Set in Docker Compose | (none) |
| `FLAGD_URL` | Full flagd evaluation URL; overrides host/port when set | (derived from host/port) |

## Observability

Metrics at `/metrics` and JSON logs are available from the start. Sending metrics, logs and traces to
another system is off until you set an endpoint. The standard OpenTelemetry settings work. See the
[Observability guide](../guides/observability.md) for steps per product.

| Variable | Description | Default |
|----------|-------------|---------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Where to send metrics, logs and traces, e.g. `http://collector:4318` | (none) |
| `OTEL_EXPORTER_OTLP_{METRICS,LOGS,TRACES}_ENDPOINT` | Full address for one signal, used instead of the one above | (none) |
| `OTEL_EXPORTER_OTLP_HEADERS` | Headers to add, such as an API key | (none) |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf`, `http/json` or `grpc` | `http/protobuf` |
| `OTEL_{METRICS,LOGS,TRACES}_EXPORTER` | `none` stops sending that signal | `otlp` when an endpoint is set |
| `OTEL_SDK_DISABLED` | `true` turns off all telemetry, including `/metrics` | `false` |
| `OTEL_SERVICE_NAME` | Name shown in your monitoring | `truss-api` |
| `LOG_LEVEL` | pino log level (`debug`/`info`/`warn`/`error`) | `info` |

## Cross-Origin

| Variable | Description | Default |
|----------|-------------|---------|
| `CORS_ALLOWED_ORIGINS` | Comma-separated frontend origins | (none) |
| `TRUSS_PUBLIC_URL` | Public URL users hit in the browser (used to infer the session-cookie `Secure` flag) | `http://localhost:3000` |
| `COOKIE_SECURE` | Force the session-cookie `Secure` flag (`true`/`false`). Inferred from the URL scheme when unset | (inferred) |

The session cookie is only marked `Secure` when you serve Truss over HTTPS. Serving over
plain HTTP (e.g. `http://localhost:3000`) keeps it non-`Secure` so the browser does not
drop it; otherwise login would never stick. Set `COOKIE_SECURE=true` to force it on behind
an HTTPS-terminating proxy that the API can't detect.

When deploying the dashboard and API on different domains, set this to allow cross-origin requests:

```ini
CORS_ALLOWED_ORIGINS=https://app.yourdomain.com,https://truss.yourdomain.com
```
