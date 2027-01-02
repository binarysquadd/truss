---
title: REST API
description: "Endpoints, filters, errors and limits of the Truss client API: query tables over HTTP, run SQL, and manage the instance with an API key."
---

The API is on the same address as the dashboard (`http://localhost:3000` by default). There are two API layers:

- **Client API** (`/v1/*`): for your applications, requires API keys
- **Dashboard API** (`/api/*`): for the Truss dashboard, uses session cookies

All client API endpoints require an API key via the `apikey` header.

## Authentication

```bash
# All /v1/* requests need an API key
curl http://localhost:3000/v1/db/users \
  -H "apikey: truss_pk_your_key"
```

Two key types: `anon` (prefix `truss_pk_`) respects RLS, `service_role` (prefix `truss_sk_`) bypasses non-`FORCE` RLS. A bare `anon` key maps to the Postgres `anon` role: **SELECT-only and default-deny**: without a JWT it can only read, and only rows a policy allows. Adding a verified JWT via `Authorization: Bearer` promotes the request to the `authenticated` role (full DML, still RLS-enforced). See [API Keys](../guides/api-keys.md).

## Data API

### SQL-over-HTTP

**`POST /v1/sql`**: Run one statement (service_role only). Reads, writes and schema changes all work. `COPY`,
`CREATE EXTENSION`, `ALTER SYSTEM` and file functions are blocked.

```json
{
  "sql": "SELECT * FROM users WHERE active = $1",
  "params": [true],
  "row_limit": 10000,
  "timeout": 10000
}
```

`timeout` is in milliseconds (default 10000, set by `QUERY_TIMEOUT_MS`, max 30000). `row_limit` is the most rows to return: 10000 by default, 50000 at most. It also applies when the
query has its own `LIMIT`. `rowLimitApplied` is `true` when rows were left out. A write always completes,
even when it returns more rows than that.

Send one statement per request, without `BEGIN` or `SET`. For several, use `/v1/sql/transaction` below.

Add `"read_only": true` to run one statement in a `READ ONLY` transaction. Postgres then rejects any
write, and the response includes `truncated` when more rows were available.

Response:
```json
{
  "rows": [...],
  "rowCount": 42,
  "columns": [{"name": "id", "dataTypeID": 23, "typeName": "int4"}],
  "command": "SELECT",
  "rowLimitApplied": false
}
```

**`POST /v1/sql/transaction`**: Execute multiple statements in a transaction (service_role only)

```json
{
  "statements": [
    {"sql": "INSERT INTO orders (total) VALUES ($1)", "params": [99.99]},
    {"sql": "UPDATE inventory SET count = count - 1 WHERE id = $1", "params": [5]}
  ]
}
```

Max 20 statements. Rolls back on any failure. Add `"dry_run": true` to run everything, see the
result, and roll back.

### Diagnostics

All need a `service_role` key.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/v1/sql/explain` | Query plan; `"analyze": true` for real timings |
| `GET` | `/v1/diagnostics/slow-queries` | Queries with the most total time |
| `GET` | `/v1/diagnostics/locks` | Blocking chains and long transactions |
| `GET` | `/v1/diagnostics/connections` | Connections, server version, size, extensions |
| `GET` | `/v1/diagnostics/tables` | Dead rows, size, vacuum and analyze times |
| `GET` | `/v1/advisors/performance` | Unused indexes and bloated tables |
| `GET` | `/v1/advisors/security` | Tables without row-level security |
| `GET` | `/v1/advisors/rls` | Tables that public keys can reach without a policy |

### Auto-REST (CRUD)

| Method | Endpoint | Description | Key type |
|--------|----------|-------------|----------|
| `GET` | `/v1/db/:table` | Select rows | anon (RLS-enforced) or service_role |
| `POST` | `/v1/db/:table` | Insert row(s) | authenticated (anon key + JWT) or service_role: a bare anon key is read-only |
| `PATCH` | `/v1/db/:table` | Update rows (filter required) | authenticated (anon key + JWT) or service_role: a bare anon key is read-only |
| `DELETE` | `/v1/db/:table` | Delete rows (filter required) | authenticated (anon key + JWT) or service_role: a bare anon key is read-only |
| `POST` | `/v1/db/rpc/:function` | Call a Postgres function | authenticated (anon key + JWT) or service_role: a bare anon key is read-only |

#### Query parameters for GET

| Param | Example | Description |
|-------|---------|-------------|
| `select` | `select=id,name,email` | Columns to return |
| `order` | `order=created_at.desc` | Sort order |
| `limit` | `limit=50` | Max rows (default 1000, max 10000) |
| `offset` | `offset=100` | Skip rows |
| Filter | `status=eq.active` | Where clause (see [filter operators](../guides/database.md#filter-operators)) |

#### Filter operators

`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `is`, `in`

Examples: `?age=gt.18`, `?name=ilike.*john*`, `?id=in.(1,2,3)`, `?deleted=is.null`

## Management API

All management endpoints require a `service_role` key, with two exceptions: `GET /v1/gateway/health` and `GET /v1/oauth2/discovery` only need a valid API key (any `anon` or `service_role` key works).

### Platform

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/status` | Comprehensive platform overview |
| `GET` | `/v1/modules` | Enabled modules |
| `GET` | `/v1/metrics` | API consumption metrics |
| `GET` | `/v1/audit-logs` | Audit log entries |

### Projects

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/projects` | List all projects |
| `GET` | `/v1/projects/:id` | Full project detail with keys, tables, storage |
| `PATCH` | `/v1/projects/:id` | Update project (name, status) |

### Database

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/database/schema` | Full schema introspection |
| `GET` | `/v1/database/tables/:schema/:table` | Table detail (columns, PKs, FKs, indexes, triggers, RLS) |
| `GET` | `/v1/branches` | List database branches |
| `GET` | `/v1/backups` | List backups |

### API Keys

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/keys` | List all keys |
| `POST` | `/v1/keys` | Create a key |
| `DELETE` | `/v1/keys/:id` | Revoke a key |
| `POST` | `/v1/keys/:id/rotate` | Rotate a key |

### Auth

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/auth/identities` | List identities |
| `GET` | `/v1/auth/identities/:id` | Identity detail |

### Storage

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/storage/buckets` | List buckets with object counts |

### Webhooks

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/webhooks` | List webhooks with delivery stats |
| `GET` | `/v1/webhooks/:id` | Webhook detail with recent logs |

### Realtime

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/realtime` | Realtime engine status + subscriptions |

### OAuth2

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/oauth2/clients` | List OAuth2 clients |
| `POST` | `/v1/oauth2/clients` | Create OAuth2 client |
| `DELETE` | `/v1/oauth2/clients/:id` | Delete OAuth2 client |
| `GET` | `/v1/oauth2/discovery` | OIDC discovery document |

### API Gateway

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/gateway/health` | Gateway health check |
| `GET` | `/v1/gateway/rules` | List access rules |

## Error format

Errors are JSON. `error` is always there. The other fields come from Postgres, so they are only
present when a query fails, and the `/v1/db` endpoints return only `error` and `code`:

```json
{
  "error": "Human-readable error message",
  "code": "POSTGRES_ERROR_CODE",
  "detail": "Additional detail from Postgres",
  "hint": "Suggested fix"
}
```

## Rate limiting

Each valid key may make 3000 requests a minute from one address (`TRUSS_RATE_LIMIT_DATA`, see [Configuration](../getting-started/configuration.md#request-limits)). You can also set a `rate_limit` (requests a minute) on a key, which counts its requests from all addresses together. Every response has headers for the limit on the key. Without one they report `-1`:

```
X-RateLimit-Limit: -1
X-RateLimit-Remaining: -1
```

When a per-key limit is configured, the headers show the limit and the remaining count in the current 60-second window, and the API returns `429 Too Many Requests` once the limit is exceeded.

## Call the dashboard API from a script

Endpoints under `/v1` take an API key. Endpoints under `/api` are the ones the dashboard uses: they
need a signed-in session, and every `POST`, `PUT`, `PATCH` and `DELETE` also needs an `X-CSRF-Token`
header that matches the `truss_csrf` cookie. Use `/v1` when both exist.

```bash
URL=http://localhost:3000
FLOW=$(curl -s "$URL/api/auth/login" | jq -r .id)

# sign in and keep the cookies
curl -s -c cookies.txt -X POST "$URL/api/auth/login" \
  -H "Content-Type: application/json" \
  -d "{\"flowId\":\"$FLOW\",\"method\":\"password\",\"identifier\":\"admin@truss.local\",\"password\":\"your-password\"}"

# any read sets a fresh CSRF cookie
curl -s -b cookies.txt -c cookies.txt "$URL/api/auth/session" > /dev/null
CSRF=$(awk '$6 == "truss_csrf" { print $7 }' cookies.txt)

curl -b cookies.txt -X POST "$URL/api/branches" \
  -H "Content-Type: application/json" -H "X-CSRF-Token: $CSRF" \
  -d '{"label": "my-test"}'
```
