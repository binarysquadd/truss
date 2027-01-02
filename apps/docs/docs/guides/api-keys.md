---
title: API Keys
description: "How anon, service_role and queue API keys differ, what each one can reach, and how to create, limit, rotate and revoke them in Truss."
---

Truss uses API keys to authenticate client API requests. Every `/v1/*` endpoint requires a key passed via the `apikey` header (or `x-api-key`).

## Key types

| Type | Prefix | RLS behavior | Use case |
|------|--------|-------------|----------|
| `anon` | `truss_pk_` | Respects RLS policies | Client-side apps, public-facing |
| `service_role` | `truss_sk_` | Bypasses non-FORCE RLS; runs as the database owner/login role | Server-side, admin scripts, CLI |
| `queue` | `truss_qk_` | Cannot reach your tables | Workers and services that only use [queues](queues.md) |

### anon keys

Anon keys are safe to expose in client-side code. They respect PostgreSQL Row-Level Security (RLS) policies, so users can only access data their policies allow.

A bare `anon` key (no `Authorization` header) maps to the Postgres `anon` role, which is **SELECT-only and default-deny**: it can only read, and only rows a matching policy allows: a table with RLS on and no policy returns nothing.

When a request uses an anon key with a JWT in the Authorization header, Truss:

1. Verifies the signature, expiry and `sub` claim, and answers `401` if any check fails
2. Sets `request.jwt.claims` and `request.jwt.sub` as Postgres session config
3. Switches to the `authenticated` role (full DML, still RLS-enforced)

RLS enforcement **fails closed**: if the `anon` / `authenticated` roles are not provisioned in the database, the Data API refuses the request rather than running on an unrestricted connection.

### service_role keys

Service role keys bypass non-`FORCE` RLS and run queries as the database owner/login role. Never expose these in client-side code. Use them for:

- Server-side API calls
- Admin scripts and migrations
- Management API endpoints (which require service_role)
- CI/CD pipelines

### queue keys

A queue key works only with `/v1/queues`. Choose what it may do (`send`, `consume`, `manage`) and, if you like, which queues it covers:

```bash
curl -X POST http://localhost:3000/api/keys \
  -H "Content-Type: application/json" \
  -d '{"keyType": "queue", "label": "email-worker", "permissions": ["consume"], "queues": ["emails"]}'
```

## Creating keys

### Via dashboard

Navigate to **Settings > API Keys** and click "Create Key". Choose the type and give it a label.

### Via API

```bash
curl -X POST http://localhost:3000/api/keys \
  -H "Content-Type: application/json" \
  -d '{"keyType": "service_role", "label": "backend-server"}'
```

Response:

```json
{
  "key": {
    "id": 1,
    "key_type": "service_role",
    "key_prefix": "truss_sk_abc",
    "label": "backend-server",
    "created_at": "2025-01-15T10:00:00Z"
  },
  "secret": "truss_sk_abcdefghij..."
}
```

The `secret` is only returned once at creation time. Store it securely.

## Using keys

Pass the key via the `apikey` header:

```bash
curl http://localhost:3000/v1/db/users \
  -H "apikey: truss_pk_your_anon_key"
```

```javascript
const res = await fetch('http://localhost:3000/v1/db/users', {
  headers: { apikey: 'truss_pk_your_anon_key' }
});
```

The `x-api-key` header also works as an alias.

## Revoking keys

```bash
curl -X DELETE http://localhost:3000/api/keys/{id}
```

Revoked keys immediately stop working. The key row is kept for audit purposes but marked as revoked.

## Rate limiting

Each valid key may make 3000 requests a minute from one address (`TRUSS_RATE_LIMIT_DATA`, see [Configuration](../getting-started/configuration.md#request-limits)). You can also set a `rate_limit` (requests a minute) on a key, which counts its requests from all addresses together. Every response has headers for the limit on the key. Without one they report `-1`:

```
X-RateLimit-Limit: -1
X-RateLimit-Remaining: -1
```

When a per-key limit is configured, the headers report that limit and the remaining count in the current 60-second window, and the API returns `429 Too Many Requests` once it is exceeded.

## Security

- Keys are stored as SHA-256 hashes: the raw key is never stored
- Each key tracks `last_used_at` for auditing
- Revoked keys are rejected immediately
- Request limits are kept in memory, in 60-second windows

## Key Rotation

To rotate a key without downtime:

1. **Create a new key** with the same type (anon or service_role)
2. **Update your application** to use the new key
3. **Verify** the new key works in production
4. **Revoke the old key** once all clients have migrated

```bash
# 1. Create new key
curl -X POST http://localhost:3000/api/keys \
  -H "Content-Type: application/json" \
  -d '{"keyType": "service_role", "label": "backend-v2"}'

# 2. Update your app's environment variable with the new key

# 3. Revoke old key
curl -X DELETE http://localhost:3000/api/keys/{old_key_id}
```

There is no automatic rotation schedule: rotation is a manual operation. The `last_used_at` timestamp on each key helps you verify whether the old key is still in use before revoking it.

## Using Keys with the Client API

All `/v1/*` endpoints require an API key. Pass it via the `apikey` header (or `x-api-key`).

### REST CRUD

```bash
# Read (anon key is fine if RLS allows it)
curl http://localhost:3000/v1/db/posts \
  -H "apikey: truss_pk_your_anon_key"

# Write (service_role key bypasses RLS)
curl -X POST http://localhost:3000/v1/db/posts \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"title": "Hello", "body": "World"}'
```

### SQL-over-HTTP

```bash
curl -X POST http://localhost:3000/v1/sql \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"sql": "SELECT count(*) FROM users"}'
```

### With JWT (anon key + authenticated user)

When using an anon key with a JWT, include the token in the `Authorization` header. Truss verifies it, then passes the claims to Postgres for RLS evaluation.

```javascript
const res = await fetch('http://localhost:3000/v1/db/messages', {
  headers: {
    'apikey': 'truss_pk_your_anon_key',
    'Authorization': `Bearer ${userJwt}`
  }
});
```

### Which tokens are trusted

Tokens signed by the bundled OAuth2 server are trusted by default. To use your own login provider, set **one** key source on the API:

| Setting | Meaning |
|---|---|
| `TRUSS_JWT_JWKS_URL` | Public keys of your provider (RS, PS, ES or EdDSA signatures) |
| `TRUSS_JWT_SECRET` | A shared HS256 secret, at least 32 characters |
| `TRUSS_JWT_ISSUER` | Required `iss` value |
| `TRUSS_JWT_AUDIENCE` | Accepted `aud` values, comma-separated |

In Helm these are `userTokens.jwksUrl`, `userTokens.existingSecret`, `userTokens.issuer` and `userTokens.audience`.

Set the issuer and audience whenever you can. Without an audience, a token your provider issued for a *different* app is accepted too. Unsigned tokens, tokens without an expiry, and client-credentials tokens are always rejected.

### Management endpoints

Management endpoints (`/v1/status`, `/v1/database/schema`, `/v1/webhooks`, etc.) require a `service_role` key:

```bash
curl http://localhost:3000/v1/status \
  -H "apikey: truss_sk_your_key"

curl http://localhost:3000/v1/database/schema \
  -H "apikey: truss_sk_your_key"
```

## Management API keys

The management API endpoints (`/v1/status`, `/v1/keys`, `/v1/database/schema`, etc.) require a `service_role` key. Attempting to access them with an `anon` key returns `403 Forbidden`.
