# @truss/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets an AI agent
(Claude Code, Claude Desktop, Cursor, ...) operate a running Truss instance: inspect the
schema, run read-only SQL, find slow queries and locks, read and write table rows, and manage
API keys, OAuth2 clients and projects.

It is a thin wrapper over Truss's API-key-authed `/v1/*` client API. No model calls, no AI
in the server itself; it is purely an interface, so there is no lock-in and nothing to pay for.

## Auth

Over HTTP, an agent can **sign in through the browser** with permissions you choose (below), or send a
**service_role** key (`truss_sk_...`, created under Settings → API Keys). Over stdio it needs a key.
A key has full access: issue a dedicated one for the agent and rotate it like any credential.

### Sign in through the browser

```bash
claude mcp add --transport http truss https://your-truss.example.com/mcp
```

Then run `/mcp` in Claude Code (or `claude mcp login truss`). Your browser opens, you sign in to
Truss, choose what the agent may do, and approve. No key is copied. Other MCP apps that support
OAuth need only the address.

You choose Off, Read or Write for four areas. Database and Diagnostics start on Read, Auth and
Platform on Off.

| Area | Read | Write adds |
|---|---|---|
| **Database** | See every table and row, run read-only SQL | Change and delete rows, call functions. Never create or change tables |
| **Diagnostics** | Slow queries, locks, connections, advisors | Nothing today |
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

## Transports

**stdio** (local, runs as a subprocess of the agent):

```bash
# Claude Code
claude mcp add truss -- env TRUSS_API_URL=http://localhost:8787 TRUSS_API_KEY=truss_sk_xxx \
  node /path/to/truss/apps/mcp/src/index.js
```

```json
// Claude Desktop / Cursor (mcpServers)
{
  "mcpServers": {
    "truss": {
      "command": "node",
      "args": ["/path/to/truss/apps/mcp/src/index.js"],
      "env": { "TRUSS_API_URL": "http://localhost:8787", "TRUSS_API_KEY": "truss_sk_xxx" }
    }
  }
}
```

**HTTP** (hosted, Streamable HTTP at `POST /mcp`): Helm runs this by default, Compose with
`--profile mcp` (new installs made by `install.sh` have it on), and the operator with
`components.mcp.enabled: true` (port `8765`). The dashboard's address also serves it at `/mcp`. The caller
signs in, or passes a key as `Authorization: Bearer truss_sk_...`; the server is stateless and scopes each
request to that caller. Run it standalone with `npm run start:http -w @truss/mcp`.

| Env | Default | |
|-----|---------|--|
| `TRUSS_API_URL` | `http://localhost:8787` | base URL of the Truss API |
| `TRUSS_API_KEY` | (required, stdio only) | a `truss_sk_` service-role key |
| `MCP_PORT` | `8765` | HTTP transport port |
| `TRUSS_PUBLIC_URL` | none | Address of the dashboard. Needed for browser sign-in |
| `TRUSS_MCP_OAUTH` | on | `false` accepts only keys |

## Tools (40)

29 tools only read. The other 11 can change data and are hidden in read-only mode.

| Toolset | Read | Can change data |
|---|---|---|
| **Database** (`database`) | `truss_database_schema`, `truss_describe_table`, `truss_run_sql`, `truss_explain_query`, `truss_query_table` | `truss_insert_rows`, `truss_update_rows`, `truss_delete_rows`, `truss_execute_sql`, `truss_call_function` |
| **Diagnostics** (`diagnostics`) | `truss_slow_queries`, `truss_locks`, `truss_connections`, `truss_table_health`, `truss_performance_advisor`, `truss_security_advisor` | none |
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
`audit_identities`. Resources: `truss://status`, `truss://schema`, `truss://modules` and
`truss://table/{schema}/{table}`.

Slow-query tools need `pg_stat_statements`. The bundled Postgres loads it; on an existing database,
run `CREATE EXTENSION pg_stat_statements` once after upgrading.

## Not included yet

Creating branches and backups, bucket creation and flag changes.

## Test

```bash
npm test -w @truss/mcp
# against a throwaway instance
TRUSS_API_KEY=truss_sk_xxx MCP_URL=http://localhost:8765/mcp node hack/mcp-live-check.mjs
```
