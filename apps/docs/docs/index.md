---
title: Welcome to Truss
seo_title: "Truss Docs: your own backend on one server"
description: "Truss is an open-source backend you run on your own server. Postgres, sign-in, permissions, OAuth2, storage and realtime behind one dashboard."
hide:
  - toc
  - path
---

# One server, your whole backend

Truss is a free, open-source backend for your project. You bring one Linux machine. You get a Postgres
database, sign-in, permissions, file storage, realtime, webhooks and a cache, with one dashboard and one
API in front of them.
{ .truss-lead }

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh -s -- --domain app.example.com
```

[Start with the Quickstart](getting-started/quickstart.md){ .md-button .md-button--primary }
[See what is not finished](getting-started/limits.md){ .md-button }

<figure class="truss-demo">
  <video controls muted playsinline preload="none" width="1280" height="800" poster="/demo/truss-demo.webp" src="/demo/truss-demo.mp4" aria-label="Truss demo, no sound. Sign in, see the database as a diagram, run a query, have a delete refused, upload a file and switch on a feature flag. Sample data."></video>
  <figcaption>Sign in, see the database as a diagram, run a query, have a delete refused, upload a file and switch on a feature flag. Sample data.</figcaption>
</figure>

## What you need

- A Linux server with about 4 GB of memory, on Intel, AMD or ARM. The installer adds Docker if it is missing
- A domain name, if you want your own address. The certificate is automatic

Node, Postgres and the sign-in services run inside the stack. There is no hosted version to sign up for.

## From nothing to a working app

1. [Install Truss](getting-started/quickstart.md) and sign in as the first admin.
2. [Create your tables](guides/database.md) and read and write them over HTTP. You write no server code for that.
3. [Create an API key](guides/api-keys.md), and choose what each user may see with
    [row-level security](guides/database.md#row-level-security-rls).
4. [Call the API](api-reference/client-sdk.md) from your app, in any language.
5. [Make it ready for real users](getting-started/self-hosting.md#hardening-read-before-exposing-to-the-internet)
    before you share the address.

Moving from Supabase? There is a [draft guide](guides/migrate-from-supabase.md).

## What is included { #what-is-truss }

| Part | What you can do | Built on |
|---|---|---|
| [Database](guides/database.md) | Browse tables, run read-only queries, see the schema as a diagram, and use every table over HTTP | PostgreSQL |
| [Full-text search](guides/search.md) | Search your tables from the API | PostgreSQL |
| [Backups and branches](guides/branching.md) | Schedule backups, and copy the database to try a change | PostgreSQL |
| [Sign-in](guides/authentication.md) | Email and password, authenticator codes, and passkeys. Social sign-in needs your own Kratos settings | Ory Kratos |
| [Permissions](guides/authorization.md) | Decide who may do what, by relation or role | Ory Keto |
| [OAuth2 and OpenID Connect](guides/oauth2.md) | Let other apps sign in with yours | Ory Hydra |
| [File storage](guides/storage.md) | Upload and share files with expiring links, over the S3 API | RustFS |
| [Realtime](guides/realtime.md) | Get a message on your server when a row changes | PostgreSQL |
| [Webhooks](guides/webhooks.md) | Call your own URL when a row changes, with a signature | |
| [Cache](guides/cache-kv.md) | Redis-compatible keys and values | Valkey |
| [Feature flags](guides/feature-flags.md) | Turn features on for everyone, a percentage or a group, and read them with OpenFeature SDKs | flagd |
| [API gateway](guides/gateway.md) | Put sign-in and permission checks in front of your own services | Ory Oathkeeper |
| [AI agents](guides/mcp.md) | Let Claude, Cursor and others work with your instance, with permissions you choose | MCP |
| [Monitoring](guides/observability.md) | Metrics and logs from the start, traces when you set an address | OpenTelemetry |

Flags with OpenFeature SDKs, the gateway and built-in HTTPS need the Docker Compose install. See the
[limits](getting-started/limits.md) for Kubernetes.

## Two ways to call it { #client-api }

Everything is on the same address as the dashboard, and needs an API key in the `apikey` header.

- **Data**, at `/v1/db/:table` and `/v1/sql`: read and change your tables, run SQL, call functions.
- **Management**, at `/v1/status`, `/v1/keys` and others: run the instance from a script or an agent.

See the [REST API](api-reference/rest-api.md).

## Where it runs { #three-ways-to-run-it }

The current release is **v{{ truss_version }}**. Use [Docker Compose](getting-started/self-hosting.md#docker-compose)
on one machine, the [Helm chart](getting-started/self-hosting.md#kubernetes-helm) on Kubernetes, or the
[operator](getting-started/self-hosting.md#kubernetes-operator) to manage several instances. You do not
need to clone the repository.

## Get help

Read [Troubleshooting](guides/troubleshooting.md), [open an issue](https://github.com/binarysquadd/truss/issues),
or write to [{{ contact_email }}](mailto:{{ contact_email }}).
