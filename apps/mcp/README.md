# @truss/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets an AI agent
(Claude Code, Claude Desktop, Cursor, ...) operate a running Truss instance: inspect the
schema, run read-only SQL, find slow queries and locks, read and write table rows, and manage
API keys, OAuth2 clients and projects.

It is a thin wrapper over Truss's API-key-authed `/v1/*` client API. No model calls, no AI
in the server itself; it is purely an interface, so there is no lock-in and nothing to pay for.

## Auth

It needs a **service_role** key (`truss_sk_...`, create one in the dashboard under
Settings → API Keys). The server inherits the key's scope, issue a dedicated key for the
agent and rotate it like any credential.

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
`--profile mcp`, and the operator with `components.mcp.enabled: true` (port `8765`). The caller passes its key as
`Authorization: Bearer truss_sk_...`; the server is stateless and scopes each request to
that key. Point your agent at `https://your-truss.example.com/mcp` (front it with your
ingress). Run it standalone with `npm run start:http -w @truss/mcp`.

| Env | Default | |
|-----|---------|--|
| `TRUSS_API_URL` | `http://localhost:8787` | base URL of the Truss API |
| `TRUSS_API_KEY` | (required, stdio only) | a `truss_sk_` service-role key |
| `MCP_PORT` | `8765` | HTTP transport port |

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
| `TRUSS_MCP_TOOLSETS` | all | Comma-separated: `database`, `diagnostics`, `auth`, `platform` |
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

Creating branches and backups, bucket creation, flag changes, and OAuth 2.1 for the HTTP transport.
Bearer service_role keys over HTTPS are the current model.

## Test

```bash
npm test -w @truss/mcp
# against a throwaway instance
TRUSS_API_KEY=truss_sk_xxx MCP_URL=http://localhost:8765/mcp node hack/mcp-live-check.mjs
```
