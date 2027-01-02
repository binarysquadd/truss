---
title: Migrate from Supabase
description: "Draft guide to move a Supabase project to Truss: database, users, files and app code, with the parts that do not carry over."
---

!!! warning "Draft, not tested end to end"

    Try this on a copy of your project first. Known gaps: the bundled Postgres has no `vector` or `pgjwt`
    extension, policies that call `auth.uid()` fail on import until you create that function, and some
    ports used below are not open in the Compose install.

This guide walks through migrating a Supabase project to Truss. The migration covers database, authentication, storage, and application code changes.

## Before You Start

Truss is an open-source, self-hosted BaaS built on the same foundations as Supabase (PostgreSQL, S3-compatible storage, auth) and adds relation-based permissions, an OAuth2 provider and feature flags. Here is what maps where:

| Supabase | Truss | Notes |
|----------|-------|-------|
| PostgreSQL | PostgreSQL | Direct compatibility. Check extensions and policies, see the note above. |
| Supabase Auth (GoTrue) | Authentication (Ory Kratos) | Different API. User data must be migrated. |
| Supabase Storage | Storage (RustFS) | Both S3-compatible. Files transfer via `aws s3 sync`. |
| Realtime | Realtime (LISTEN/NOTIFY) | Different client API, same PostgreSQL mechanism. |
| Edge Functions (Deno) | Not built-in | Use webhooks, external functions, or your own serverless platform. |
| Supabase JS Client | Truss Client API | Different SDK. See the [Client SDK](../api-reference/client-sdk.md) docs. |

---

## Step 1: Migrate the Database

### Export from Supabase

Use `pg_dump` to export your Supabase database. You can find connection details in the Supabase dashboard under **Settings > Database**.

```bash
# Export schema and data (excluding Supabase internal schemas)
pg_dump \
  --clean --if-exists \
  --no-owner --no-privileges \
  --exclude-schema='supabase_*' \
  --exclude-schema='_supabase' \
  --exclude-schema='extensions' \
  --exclude-schema='_realtime' \
  --exclude-schema='supabase_functions' \
  --exclude-schema='storage' \
  --exclude-schema='auth' \
  "postgresql://postgres:[password]@db.[ref].supabase.co:5432/postgres" \
  > supabase_export.sql
```

The `--exclude-schema` flags skip Supabase-specific internal schemas that don't apply to Truss.

### Import into Truss

```bash
# Restore into your Truss database
psql "$DATABASE_URL" < supabase_export.sql
```

Or use the Truss Migration API to run the SQL:

```bash
# Place the export as a migration file and run it
cp supabase_export.sql apps/api/db/migrations/001_supabase-import.sql
curl -X POST http://localhost:3000/api/migrations/idempotent/run
```

### Verify

After import, check your tables and data in the Truss SQL workbench:

```sql
SELECT schemaname, tablename
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
```

### Extensions

Supabase enables several PostgreSQL extensions by default. Enable any you need in Truss:

```sql
-- Common Supabase extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pgjwt";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "vector";  -- if using pgvector
```

Run these via `psql` or the Truss Migration API. See [Extensions](extensions.md) for the full list of supported extensions.

---

## Step 2: Migrate Authentication

Supabase Auth (GoTrue) and Truss Authentication (Ory Kratos) use different schemas and identity models. Users must be exported and re-imported.

### Export users from Supabase

```sql
-- Run this against your Supabase database
SELECT
  id,
  email,
  encrypted_password,
  raw_user_meta_data,
  created_at,
  email_confirmed_at
FROM auth.users
ORDER BY created_at;
```

Save the results as CSV or JSON.

### Import into Truss via Kratos Admin API

For each user, create an identity directly through the Ory Kratos Admin API (Truss does not proxy identity creation):

```bash
curl -X POST ${KRATOS_ADMIN_URL}/admin/identities \
  -H "Content-Type: application/json" \
  -d '{
    "schema_id": "default",
    "traits": {
      "email": "user@example.com"
    },
    "credentials": {
      "password": {
        "config": {
          "password": "temporary-password-123"
        }
      }
    }
  }'
```

**Important notes on password migration:**

- Supabase uses bcrypt hashes. Ory Kratos also supports bcrypt, but importing pre-hashed passwords requires direct Kratos admin API access (not the Truss proxy).
- The simplest approach: import users with temporary passwords and trigger a password reset flow for each user.
- For bulk imports, script the API calls in a loop or use the Kratos admin API directly.

### Trigger password resets

After importing, send recovery emails so users can set new passwords. Recovery is a two-step flow: initialize it, then submit the email with the returned `flowId`:

```bash
# 1. Initialize a recovery flow (returns a flow with an "id")
curl http://localhost:3000/api/auth/recovery

# 2. Submit the recovery request
curl -X POST http://localhost:3000/api/auth/recovery \
  -H "Content-Type: application/json" \
  -d '{"flowId": "<flow-id>", "email": "user@example.com", "method": "link"}'
```

### Migrate user metadata

Supabase stores custom user data in `raw_user_meta_data`. In Truss, use Kratos identity traits or metadata. Update identities directly through the Ory Kratos Admin API (the Truss `/v1/auth/identities` surface is read-only / GET):

```bash
curl -X PUT ${KRATOS_ADMIN_URL}/admin/identities/{identity-id} \
  -H "Content-Type: application/json" \
  -d '{
    "schema_id": "default",
    "traits": {
      "email": "user@example.com",
      "name": "Alice Smith"
    },
    "metadata_public": {
      "avatar_url": "https://...",
      "role": "admin"
    }
  }'
```

---

## Step 3: Migrate Storage

Both Supabase Storage and Truss Storage (RustFS) are S3-compatible. Use the AWS CLI to sync files.

### Configure AWS CLI for both services

```bash
# Supabase S3 credentials (from Supabase dashboard > Settings > Storage)
export SUPABASE_S3_ENDPOINT="https://[ref].supabase.co/storage/v1/s3"
export SUPABASE_ACCESS_KEY="your-supabase-access-key"
export SUPABASE_SECRET_KEY="your-supabase-secret-key"

# Truss RustFS credentials (from your .env or Truss dashboard > Storage)
export TRUSS_S3_ENDPOINT="http://your-truss-host:9000"
export TRUSS_ACCESS_KEY="your-rustfs-access-key"
export TRUSS_SECRET_KEY="your-rustfs-secret-key"
```

### Sync files

```bash
# Download from Supabase
aws s3 sync \
  s3://your-bucket/ ./supabase-files/ \
  --endpoint-url "$SUPABASE_S3_ENDPOINT" \
  --profile supabase

# Create the bucket in Truss RustFS
aws s3 mb s3://your-bucket \
  --endpoint-url "$TRUSS_S3_ENDPOINT" \
  --profile truss

# Upload to Truss
aws s3 sync \
  ./supabase-files/ s3://your-bucket/ \
  --endpoint-url "$TRUSS_S3_ENDPOINT" \
  --profile truss
```

Configure AWS CLI profiles in `~/.aws/credentials`:

```ini
[supabase]
aws_access_key_id = your-supabase-access-key
aws_secret_access_key = your-supabase-secret-key

[truss]
aws_access_key_id = your-rustfs-access-key
aws_secret_access_key = your-rustfs-secret-key
```

### Update storage references

If your application stores file URLs, update them to point to Truss:

```sql
-- Example: update a column that stores file URLs
UPDATE profiles
SET avatar_url = REPLACE(
  avatar_url,
  'https://[ref].supabase.co/storage/v1/object/public/',
  'http://your-truss-host:9000/'
);
```

---

## Step 4: Row-Level Security

Supabase RLS policies are standard PostgreSQL. They transfer directly to Truss with no changes.

After importing your database (Step 1), verify your policies are intact:

```sql
SELECT schemaname, tablename, policyname, cmd, qual
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;
```

**One difference:** Supabase provides helper functions like `auth.uid()` and `auth.role()` that reference the JWT claims of the current request. These functions do not exist in Truss, but Truss natively populates the same session variables: on every authenticated Data API request it sets `request.jwt.claims` and `request.jwt.sub`, and it ships built-in `anon` and `authenticated` roles (the `anon` role is SELECT-only). You have two options:

1. **Create equivalent functions** that read from the session variable Truss sets:

```sql
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('request.jwt.sub', true), '')::uuid;
$$ LANGUAGE sql STABLE;
```

2. **Rewrite policies** to use standard PostgreSQL session variables or role-based checks.

After importing, run the [RLS advisor](database.md#rls-advisor) (`GET /api/advisor/rls`) to confirm no client-exposed public table was left with RLS disabled or policy-less.

---

## Step 5: Realtime

Supabase Realtime uses a custom protocol over WebSocket with channel subscriptions. Truss Realtime uses PostgreSQL LISTEN/NOTIFY with a simpler WebSocket API.

### Supabase (before)

```javascript
import { createClient } from '@supabase/supabase-js';
const supabase = createClient(url, key);

supabase
  .channel('messages')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
    console.log('New message:', payload.new);
  })
  .subscribe();
```

### Truss (after)

First, subscribe to the table via API or dashboard:

```bash
curl -X POST http://localhost:3000/api/realtime/subscribe \
  -H "Content-Type: application/json" \
  -d '{"schema": "public", "table": "messages"}'
```

Then connect via WebSocket:

```javascript
// On your server: table changes need a service_role key
const ws = new WebSocket(`wss://your-truss-host/realtime?apikey=${process.env.TRUSS_SERVICE_KEY}`);

ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', table: 'messages' }));

ws.onmessage = (event) => {
  const data = JSON.parse(event.data);
  if (data.table === 'messages' && data.type === 'INSERT') {
    console.log('New message:', data.new);
  }
};
```

Unlike Supabase, Truss does not send table changes to `anon` keys, because row-level security is not
applied to them. The [Realtime](realtime.md#passing-changes-on-to-browsers) guide shows how to pass
them on to browsers.

---

## Step 6: Edge Functions

Supabase Edge Functions (Deno Deploy) are not directly supported in Truss. Alternatives:

| Pattern | Truss equivalent |
|---------|-----------------|
| HTTP-triggered functions | [Webhooks](webhooks.md): trigger HTTP calls on database events |
| Scheduled functions | External cron (e.g., GitHub Actions, cron job) calling the Truss API |
| Background processing | Webhooks + your own worker service |
| Custom API endpoints | Deploy your own Express/Fastify/Hono service alongside Truss |

If you have edge functions that respond to database changes, webhooks are the closest replacement. Configure them in the Truss dashboard under **Webhooks** to fire on INSERT, UPDATE, or DELETE events.

---

## Step 7: Update Application Code

### Replace the Supabase client

Remove the Supabase JS client and use the Truss Client API or direct PostgreSQL connections:

```bash
npm uninstall @supabase/supabase-js
```

For database queries, use an ORM like [Drizzle](drizzle.md) or [Prisma](prisma.md), or connect directly with `pg` / `postgres`.

For auth, storage, and realtime, use the Truss REST API. See the [REST API](../api-reference/rest-api.md) and [Client SDK](../api-reference/client-sdk.md) references.

### Environment variables

Replace Supabase environment variables:

```bash
# Before (Supabase)
SUPABASE_URL=https://[ref].supabase.co
SUPABASE_ANON_KEY=eyJ...
SUPABASE_SERVICE_ROLE_KEY=eyJ...

# After (Truss)
DATABASE_URL=postgresql://postgres:password@your-truss-host:5432/truss_t_your_database
TRUSS_API_URL=https://your-truss-host
TRUSS_API_KEY=your-truss-api-key
STORAGE_S3_ENDPOINT=http://your-truss-host:9000
```

---

## Migration Checklist

- [ ] Export database with `pg_dump` (excluding Supabase internal schemas)
- [ ] Import into Truss with `psql` or Migration API
- [ ] Verify tables, indexes, and extensions
- [ ] Export auth users and import into Kratos
- [ ] Send password reset emails to migrated users
- [ ] Sync storage files via `aws s3 sync`
- [ ] Update file URL references in the database
- [ ] Verify RLS policies (replace `auth.uid()` if used)
- [ ] Set up realtime subscriptions for needed tables
- [ ] Replace edge functions with webhooks or external services
- [ ] Update application code to use Truss APIs
- [ ] Update environment variables
- [ ] Run integration tests against the Truss instance
