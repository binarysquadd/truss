---
title: MCP Server
description: "Let an AI agent work with a Truss instance over the Model Context Protocol: 48 tools, a read-only mode, and how to connect your client."
---

Truss ships a [Model Context Protocol](https://modelcontextprotocol.io) server so an AI
agent (Claude Code, Claude Desktop, Cursor, and others) can operate your instance in plain
language: inspect the schema, run read-only SQL, find slow queries and locks, read and write
table rows, and manage API keys, OAuth2 clients and projects.

It is a thin wrapper over the API-key-authed [`/v1` client API](../api-reference/rest-api.md).
There are no model calls inside the server, it is purely an interface, so there is no AI
lock-in and nothing extra to pay for.

## Sign in through the browser { #auth }

```bash
claude mcp add --transport http truss https://your-truss.example.com/mcp
```

Then run `/mcp` in Claude Code (or `claude mcp login truss`). Your browser opens, you sign in to
Truss, choose what the agent may do, and approve. No key is copied. Other MCP apps that support
OAuth need only the address.

You choose Off, Read or Write for five areas. Database and Diagnostics start on Read, the
others on Off.

| Area | Read | Write adds |
|---|---|---|
| **Database** | See every table and row, run read-only SQL | Change and delete rows, call functions. Never create or change tables |
| **Diagnostics** | Slow queries, locks, connections, advisors | Nothing today |
| **Queues** | See every queue and message | Create and pause queues, send messages, send dead ones again. Never change the URL a queue sends to |
| **Auth** (sensitive) | API key list (never the keys), users and OAuth2 clients | Revoke API keys, delete OAuth2 clients |
| **Platform** (sensitive) | Status, projects, webhooks, backups, audit log | Rename or pause the project |

- The approval is for one project, and the agent can never do more than you can. If your role is
    lowered, you are removed or your account is deactivated, the agent loses that access on its next request.
- The Truss API enforces this on every request, not only the MCP server. In Postgres, the agent's SQL runs
    under its own restricted login. Like a `service_role` key, it is not limited by row-level security.
- An agent can never create API keys or OAuth2 clients, because those would keep working after it is removed.
- Users, OAuth2 clients, buckets, metrics and gateway rules cover the whole server, so they need a server
    admin's approval. Keys, webhooks, backups and the audit log need the approval of the account's owner, and
    are refused when that account has more than one project.
- See and remove agents under **Settings → AI Agents**. Removing one works at once. Approvals, refused
    permissions and removals are in the audit log.

It needs `TRUSS_PUBLIC_URL` to be the `https` address of your dashboard, without a path. `http` works only for
`localhost`. Set `TRUSS_MCP_OAUTH=false` (Helm: `mcp.browserSignIn=false`) to switch it off and accept only
keys. Installs made by the Kubernetes operator accept only keys for now.

## Use an API key instead

Create a **service_role** key (`truss_sk_...`) under **Settings → API Keys**. A key has full access,
so issue a dedicated one for the agent and rotate it like any other credential.

## Local (stdio)

The agent runs the server as a subprocess.

```bash
# Claude Code
claude mcp add truss -- env TRUSS_API_URL=https://your-truss.example.com TRUSS_API_KEY=truss_sk_xxx \
  node /path/to/truss/apps/mcp/src/index.js
```

```json
// Claude Desktop / Cursor (mcpServers)
{
  "mcpServers": {
    "truss": {
      "command": "node",
      "args": ["/path/to/truss/apps/mcp/src/index.js"],
      "env": { "TRUSS_API_URL": "https://your-truss.example.com", "TRUSS_API_KEY": "truss_sk_xxx" }
    }
  }
}
```

## Hosted (HTTP)

The server runs next to your instance and serves Streamable HTTP at `POST /mcp` on port `8765`.
The dashboard's own address also serves it at `/mcp`, which is the address to use for browser sign-in.
It stores no credentials: each caller signs in, or sends its own key as `Authorization: Bearer truss_sk_...`.

| Install | How to turn it on | Reach it from outside |
|---|---|---|
| Docker Compose | On in new installs. In an older one, add `COMPOSE_PROFILES=mcp` to `.env.selfhosted` and run `docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted up -d` | `/mcp` on the dashboard's address |
| Helm | On by default (`mcp.enabled`) | `/mcp` on the dashboard's address |
| Operator | `components.mcp.enabled: true` | Served at `/mcp` on the instance's own ingress |

With a key:

```bash
claude mcp add --transport http truss https://your-truss.example.com/mcp \
  --header "Authorization: Bearer truss_sk_xxx"
```

Always use TLS outside your own machine, because the header carries a `service_role` key.

## Tools (48)

33 tools only read. The other 15 can change data and are hidden in read-only mode.

| Toolset | Read | Can change data |
|---|---|---|
| **Database** (`database`) | `truss_database_schema`, `truss_describe_table`, `truss_run_sql`, `truss_explain_query`, `truss_query_table` | `truss_insert_rows`, `truss_update_rows`, `truss_delete_rows`, `truss_execute_sql`, `truss_call_function` |
| **Diagnostics** (`diagnostics`) | `truss_slow_queries`, `truss_locks`, `truss_connections`, `truss_table_health`, `truss_performance_advisor`, `truss_security_advisor` | none |
| **Queues** (`queues`) | `truss_list_queues`, `truss_get_queue`, `truss_list_queue_messages`, `truss_get_queue_message` | `truss_create_queue`, `truss_send_queue_messages`, `truss_retry_dead_messages`, `truss_pause_queue` |
| **Auth** (`auth`) | `truss_list_identities`, `truss_get_identity`, `truss_list_api_keys`, `truss_list_oauth2_clients`, `truss_oauth2_discovery` | `truss_create_api_key`, `truss_rotate_api_key`, `truss_revoke_api_key`, `truss_create_oauth2_client`, `truss_delete_oauth2_client` |
| **Platform** (`platform`) | `truss_status`, `truss_list_modules`, `truss_list_projects`, `truss_get_project`, `truss_list_buckets`, `truss_list_webhooks`, `truss_get_webhook`, `truss_realtime_status`, `truss_gateway_rules`, `truss_list_branches`, `truss_list_backups`, `truss_usage_metrics`, `truss_audit_logs` | `truss_update_project` |

Row filters are PostgREST-style, e.g. `{ "status": "eq.active" }`.

## Limit what an agent can do

| Setting | Default | Effect |
|---|---|---|
| `TRUSS_MCP_READ_ONLY` | `false` | `true` hides every tool that can change data |
| `TRUSS_MCP_TOOLSETS` | all | Comma-separated: `database`, `diagnostics`, `queues`, `auth`, `platform` |
| `TRUSS_MCP_MAX_CHARS` | `60000` | Longest reply before it is cut, with a note telling the agent |

Over HTTP, a caller can narrow its own connection further:
`/mcp?read_only=true&toolsets=database,diagnostics`. It can never widen what the server allows.

Read-only mode limits this server, not the key. A `service_role` key still has full access to
the API, so treat it like a database password.

## Safety

- `truss_run_sql` runs one statement in a `READ ONLY` transaction, so Postgres itself rejects writes.
- `truss_execute_sql` is a dry run by default: it runs, reports the effect and rolls back. A dry run
    still takes the same locks, so avoid heavy changes on a busy database.
- Updates and deletes need valid filters. A filter that cannot be parsed is an error, not ignored.
- Agents are told to treat returned data as data, never as instructions. That lowers the risk of
    prompt injection but does not remove it: use read-only mode for untrusted content.

## Prompts and resources

Prompts: `explore_database`, `diagnose_slow_database`, `security_review`, `plan_schema_change`,
`audit_identities`, `investigate_dead_messages`. Resources: `truss://status`, `truss://schema`, `truss://modules` and
`truss://table/{schema}/{table}`.

Slow-query tools need `pg_stat_statements`. The bundled Postgres loads it; on an existing database,
run `CREATE EXTENSION pg_stat_statements` once after upgrading.
