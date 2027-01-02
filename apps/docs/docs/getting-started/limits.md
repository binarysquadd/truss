---
title: Limits and Known Issues
description: "What Truss {{ truss_version }} does not do yet: sign-in methods, the gateway and flags on Kubernetes, queues, branches, vectors with Helm and more than one project."
---

Truss is in public beta. This is what is missing or unfinished in {{ truss_version }}, so you can decide before you
install. Found something else? [Open an issue](https://github.com/binarysquadd/truss/issues),
or write to [{{ contact_email }}](mailto:{{ contact_email }}).

## Where it runs

- One server is one point of failure. Failover needs Kubernetes and the operator.
- One organization and one project per install.
- There is no hosted version.
- The Kubernetes operator does not install the Ory services (sign-in, permissions, OAuth2). You provide them.

## Sign-in

- No SAML, LDAP, magic links or sign-in by emailed code.
- Social sign-in needs your own Ory Kratos configuration.
- The Helm chart turns on passwords and recovery only. Docker Compose adds authenticator apps, recovery
    codes and passkeys. See [the table](../guides/authentication.md#login-methods).
- People can sign in before they verify their email address. An administrator can send the verification email.

## Features

| Feature | Limit today |
|---|---|
| [API gateway](../guides/gateway.md) | Works with Docker Compose. With Helm and the operator, rules are saved but not applied |
| [Feature flags](../guides/feature-flags.md) | OpenFeature SDKs and targeting work with Docker Compose. With Helm and the operator, only on, off and the rollout percentage |
| [Queues](../guides/queues.md#limits) | One worker gets each message. No replay, no streams with many readers and no schedules |
| [Webhooks](../guides/webhooks.md) | An event can arrive twice, and a later event can arrive before an earlier one that is tried again |
| [Branches](../guides/branching.md) | Full copies that never expire. Creating one briefly disconnects the original |
| [Vectors](../guides/vectors.md) | Included with Docker Compose. The Postgres in the Helm chart has no pgvector. [Older installs](upgrading.md#adding-pgvector-to-an-older-install) need one extra step. Indexes work up to 2,000 dimensions |
| [Permissions](../guides/authorization.md) | No reverse lookup and no bulk import |
| [SQL workbench](../guides/database.md) | Reads only. Use [`/v1/sql`](../api-reference/rest-api.md#sql-over-http) for writes |
| [Realtime](../guides/realtime.md) | Table changes go only to `service_role` keys, so you pass them on to browsers from your server |
| [Migrations](../guides/migrations.md) | Prisma's tracking table is not recognised |
| [MCP server](../guides/mcp.md) | With the Kubernetes operator, agents need an API key. Browser sign-in works with Compose and Helm |
| [Point-in-time recovery](../guides/point-in-time-recovery.md) | Only with the operator, and you restore by command |
| Edge functions, scheduled jobs | Not included |
| Client libraries | None. You call the [REST API](../api-reference/rest-api.md) |
