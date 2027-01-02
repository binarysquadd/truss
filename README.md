<h1 align="center">Truss</h1>

<p align="center"><b>The backend for your next product, on infrastructure you own.</b></p>

<p align="center">
  Postgres, sign-in, permissions, file storage and realtime behind one console.<br>
  Open source, and yours to run.
</p>

<p align="center">
  <a href="https://docs.truss.binarysquad.org"><b>Docs</b></a> ·
  <a href="docs/INSTALL.md"><b>Install</b></a> ·
  <a href="docs/FEATURES.md">Features</a> ·
  <a href="https://truss.binarysquad.org">Website</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL v3" src="https://img.shields.io/badge/License-AGPL_v3-blue.svg"></a>
  <a href="https://github.com/binarysquadd/truss/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/binarysquadd/truss"></a>
  <a href="https://github.com/binarysquadd/truss/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/binarysquadd/truss/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  <a href="apps/docs/public/demo/truss-demo.mp4"><img alt="The Truss console: schema diagram, a query, a refused delete, a file upload and a feature flag" src="apps/docs/public/demo/truss-preview.webp" width="800"></a><br>
  <sub>Sign in, see the database as a diagram, run a query, have a delete refused, upload a file and switch on a feature flag. Sample data. <a href="apps/docs/public/demo/truss-demo.mp4">Watch the full video</a>.</sub>
</p>

Most products need the same things before the interesting work starts: a database, accounts,
permissions, somewhere to put files, and a way to see what is going on. Truss brings proven open
source projects together for each of those and gives you one place to run them. Your data stays in
plain Postgres, on your own machines.

<p align="center">
  <a href="docs/truss-hld.png"><img alt="Truss at a glance: users, apps and AI agents reach the console, API and MCP server, which sit on Postgres, Ory, RustFS, flagd and Valkey. It installs with Docker Compose, Helm or the Kubernetes operator." src="docs/truss-hld.png" width="900"></a>
</p>

## What you get

| | |
|---|---|
| **Database** | A read-only SQL editor, schema browser and diagrams, instant REST API, row-level security, full-text search, vectors, branches and scheduled backups |
| **Authentication** | Email and password, password recovery, social sign-in, passkeys and multi-factor |
| **Permissions** | Fine-grained, relationship-based access control, for questions like "can this person edit this document?" |
| **OAuth2 / OIDC** | Let other apps sign in with yours |
| **Storage** | S3-compatible buckets, with links that expire |
| **Queues** | Background jobs on your Postgres: retries, ordering, a list of failed jobs, and sending in the same transaction as your data |
| **Realtime and webhooks** | Row changes sent to browsers and to your own services, with retries |
| **Everyday extras** | Cache, feature flags, an API gateway, API keys and audit logs |
| **AI agents** | An MCP server with 48 tools, so Claude or Cursor can work with your backend. You approve each agent in the browser and choose what it may do |

## Why teams pick it

- **Nothing to unlearn.** It is Postgres, S3 and OpenID Connect underneath. Your existing tools keep
  working, and leaving is a database dump away.
- **Careful by default.** The SQL editor only reads, cross-origin requests are refused until
  you allow them, and admin actions need an admin.
- **Runs where you run.** One machine with Docker Compose, or Kubernetes with a Helm chart or an
  operator.
- **Fits your monitoring.** Metrics, logs and traces use OpenTelemetry, so they can go to Grafana,
  VictoriaMetrics, Datadog or whatever you already have. All of it is optional.

## Get started

One Linux server with about 4 GB of memory runs all of it. Point a domain at the server, then:

```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh -s -- --domain app.example.com
```

It installs Docker if it is missing, makes the secrets, gets a certificate and shows your login. No domain?
Use `--domain auto`. On your own computer, leave the option out and open `http://localhost:3000`.

Later, `./truss backup`, `./truss update` and `./truss restore` look after it. The
[install guide](docs/INSTALL.md) covers Kubernetes, and what to set before going live.

## How it works

Each request path, database and event flow inside one install. Click to enlarge.

<p align="center">
  <a href="docs/truss-lld.png"><img alt="Inside Truss: request paths for the console, API keys and MCP, the PostgreSQL databases and schemas, realtime and webhook events, tenant separation, and the steps the operator takes." src="docs/truss-lld.png" width="900"></a>
</p>

Truss stands on [PostgreSQL](https://www.postgresql.org), [Ory](https://www.ory.sh),
[RustFS](https://rustfs.com), [Valkey](https://valkey.io) and [flagd](https://flagd.dev). We are
grateful to the people who build them.

## One edition

This repository is the complete product, with every feature above. There is no paid plan and no hosted
version. Each install has one organization, project and environment.

## Learn more

- [Documentation](https://docs.truss.binarysquad.org): guides, configuration and API reference
- [Install guide](docs/INSTALL.md): Docker Compose, Helm, operator, and going to production
- [Observability](https://docs.truss.binarysquad.org/guides/observability/): connect your monitoring
- [Contributing](CONTRIBUTING.md): run it from source and send a change
- [Security policy](SECURITY.md): report a vulnerability privately

Truss is licensed under [AGPL-3.0](LICENSE).
