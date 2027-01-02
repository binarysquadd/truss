---
title: Database
description: "Work with Postgres in Truss: the SQL workbench, filters over HTTP with Auto-REST, roles, row-level security, connection pools and backups."
---

!!! note "Signing in to `/api`"

    Samples that call `/api` leave out the session cookie and the `X-CSRF-Token` header that writes need.
    See [Call the dashboard API from a script](../api-reference/rest-api.md#call-the-dashboard-api-from-a-script).

Truss wraps PostgreSQL with a SQL workbench, schema browser, ERD visualizer, and a client API for your applications. The dashboard lets you browse tables, run queries, and visualize your schema. The client API gives you SQL-over-HTTP and automatic CRUD endpoints.

## Which database your data is in

Each organization has its own Postgres database, named `truss_t_` followed by 12 characters. The console, your API keys, realtime, webhooks and search all use it. **Database > Overview** shows its name, and that is the one to put in a connection string.

The main database, `truss` by default, holds accounts, permissions and Truss settings. Keep your own tables out of it.

If the database user is not allowed to create databases, Truss uses the main one for everything.

!!! note "Installs from before 0.5"

    Versions before 0.5 showed the main database in the console, while API keys used the organization's own one. After upgrading, an admin sees a **Copy tables** notice if there are tables to bring across. It copies them in one transaction and leaves the originals as they are. If a table with the same name already exists in the new database, nothing is copied and the notice lists the clash. Point any direct connection strings at the new database as well.

## SQL-over-HTTP

Run arbitrary SQL via the client API. Requires a `service_role` API key.

```bash
curl -X POST http://localhost:3000/v1/sql \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT id, name, email FROM users WHERE active = true",
    "params": [],
    "row_limit": 100
  }'
```

```javascript
const res = await fetch('http://localhost:3000/v1/sql', {
  method: 'POST',
  headers: {
    'apikey': 'truss_sk_your_key',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    sql: 'SELECT * FROM users WHERE id = $1',
    params: [42]
  })
});
const { rows, columns, rowCount } = await res.json();
```

Response includes `rows`, `rowCount`, `columns` (with type info), and `command` (SELECT, INSERT, etc.).

### Transactions

Bundle multiple statements in a single transaction:

```bash
curl -X POST http://localhost:3000/v1/sql/transaction \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "statements": [
      {"sql": "INSERT INTO orders (user_id, total) VALUES ($1, $2)", "params": [1, 99.99]},
      {"sql": "UPDATE users SET order_count = order_count + 1 WHERE id = $1", "params": [1]}
    ]
  }'
```

Up to 20 statements per transaction. If any statement fails, the entire transaction rolls back.

## Auto-REST (CRUD)

Every table gets automatic REST endpoints at `/v1/db/:table`. Works with both `anon` and `service_role` keys.

### Select rows

```bash
# Get all users
curl "http://localhost:3000/v1/db/users" \
  -H "apikey: truss_pk_your_anon_key"

# With filters, ordering, pagination
curl "http://localhost:3000/v1/db/users?active=eq.true&order=created_at.desc&limit=10&offset=0" \
  -H "apikey: truss_pk_your_anon_key"

# Select specific columns
curl "http://localhost:3000/v1/db/users?select=id,name,email" \
  -H "apikey: truss_pk_your_anon_key"
```

### Filter operators

| Operator | Example | SQL equivalent |
|----------|---------|---------------|
| `eq` | `?status=eq.active` | `status = 'active'` |
| `neq` | `?role=neq.admin` | `role != 'admin'` |
| `gt` / `gte` | `?age=gt.18` | `age > 18` |
| `lt` / `lte` | `?price=lt.100` | `price < 100` |
| `like` | `?name=like.*john*` | `name LIKE '%john%'` |
| `ilike` | `?name=ilike.*john*` | `name ILIKE '%john%'` |
| `is` | `?deleted_at=is.null` | `deleted_at IS NULL` |
| `in` | `?id=in.(1,2,3)` | `id IN (1, 2, 3)` |

### Insert rows

```bash
# Single row
curl -X POST http://localhost:3000/v1/db/users \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice", "email": "alice@example.com"}'

# Multiple rows
curl -X POST http://localhost:3000/v1/db/users \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '[
    {"name": "Alice", "email": "alice@example.com"},
    {"name": "Bob", "email": "bob@example.com"}
  ]'
```

### Update rows

Filters are required: you can't update without a WHERE clause.

```bash
curl -X PATCH "http://localhost:3000/v1/db/users?id=eq.42" \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"name": "Updated Name"}'
```

### Delete rows

Filters are required: you can't delete without a WHERE clause.

```bash
curl -X DELETE "http://localhost:3000/v1/db/users?id=eq.42" \
  -H "apikey: truss_sk_your_key"
```

### Call functions

```bash
curl -X POST http://localhost:3000/v1/db/rpc/my_function \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"arg1": "value1", "arg2": 42}'
```

## Row-Level Security (RLS)

Every `/v1/db` and `/v1/db/rpc` request runs inside a transaction under a Postgres role, so your RLS policies are enforced:

- An **`anon` key with no token** runs as the `anon` role: RLS-enforced, **SELECT-only**, and **default-deny** (a table with RLS enabled but no policy returns nothing).
- Attach a user's signed JWT via `Authorization: Bearer <jwt>` and, once [its signature is verified](api-keys.md#which-tokens-are-trusted), the request runs as **`authenticated`** (full DML, still RLS-enforced), with the claims available to policies:
    - `current_setting('request.jwt.claims', true)`: full JWT payload (JSON)
    - `current_setting('request.jwt.sub', true)`: the `sub` claim (user ID), Supabase `auth.uid()` style
- A **`service_role` key** runs as the database **owner** and bypasses **non-FORCE** RLS (a table with `FORCE ROW LEVEL SECURITY` still applies).

The data plane **fails closed**: if the `anon`/`authenticated` roles aren't provisioned, the request is rejected rather than run as the owner. Use the [RLS advisor](#rls-advisor) to catch client-exposed tables that have RLS disabled.

## SQL Workbench

The SQL workbench is the primary interface for running queries against your database. It is built on the Monaco editor (the same editor that powers VS Code).

### Monaco editor

The editor provides:

- **Syntax highlighting** for SQL keywords, strings, numbers, and comments
- **Autocomplete** for table names, column names, functions, and SQL keywords: powered by your live schema
- **Multi-cursor editing** and standard keyboard shortcuts (Ctrl+D, Ctrl+Shift+K, etc.)
- **Run selection**: highlight a portion of your query and execute only that fragment
- **Keyboard shortcut**: press Ctrl+Enter (Cmd+Enter on macOS) to execute the current query

### Query history

Every query you execute is saved to your local session history. The history panel lets you:

- Browse previously executed queries with timestamps
- Click any entry to load it back into the editor
- See execution time and row count for past queries

### Saved queries

Save frequently used queries with a label for quick access. Saved queries persist across sessions.

## ERD Visualization

The entity-relationship diagram (ERD) view generates a visual map of your database schema using ReactFlow. It displays:

- **Tables as nodes**: each node shows the table name, columns, data types, and constraint indicators (PK, FK, NOT NULL)
- **Foreign key relationships** as directed edges between nodes
- **Draggable layout**: rearrange nodes freely to organize your diagram
- **Auto-layout**: click the layout button to auto-arrange tables by relationship proximity
- **Zoom and pan**: scroll to zoom, drag the canvas to pan

Navigate to **Database > ERD** in the dashboard to view it. The diagram updates automatically when your schema changes.

## Database Branching

Database branching lets you create isolated copies of your database for testing, development, or migrations: without touching production data.

### How it works

A branch is a full PostgreSQL database created from a template of your current database using `CREATE DATABASE ... TEMPLATE`. This gives you an exact copy of schema and data at the point of creation.

### Creating a branch

```bash
curl -X POST http://localhost:3000/api/branches \
  -H "Content-Type: application/json" \
  -d '{
    "label": "feature-user-profiles",
    "ttlHours": 24
  }'
```

- **label**: a human-readable name for the branch (max 60 characters)
- **ttlHours**: stored with the branch. Nothing deletes the branch when the time is up yet

!!! note "Admin session required"

    Creating and deleting branches require an admin dashboard session (a `truss_session` cookie
    for an admin identity), and so does switching to one. Listing them does not.

### Listing branches

```bash
curl http://localhost:3000/api/branches
```

Returns all active branches with their size in bytes, creation timestamp, and TTL status.

### Switching to a branch

From the dashboard, click on a branch to switch your active database connection to it. The SQL workbench, schema browser, and ERD all reflect the branch's state. Writes to the branch do not affect the main database. The switch changes the connection for everyone
who uses this instance.

### Deleting a branch

```bash
curl -X DELETE http://localhost:3000/api/branches/{id}
```

Branch databases are dropped entirely. This action is irreversible.

### Delete branches yourself { #ttl-auto-expire }

Branches do not expire on their own yet, even with `ttlHours`. Each one is a full copy and uses as much
disk as the original, so delete the ones you no longer need. There is no limit on how many you create.

## Environments

Each project can run isolated **environments** (e.g. `dev`, `staging`, `production`). An
environment is derived from its project: it gets its own Postgres schema and storage bucket
(`<project-schema>_<slug>` and `<project-bucket>-<slug>`), so work in one environment never
touches another. One environment is marked default and cannot be deleted while it holds that
role. The single-instance core is capped at one environment per project.

```bash
# List environments for a project
curl http://localhost:3000/api/projects/{projectId}/environments

# Create an environment (name + URL-safe slug)
curl -X POST http://localhost:3000/api/projects/{projectId}/environments \
  -H "Content-Type: application/json" \
  -d '{"name": "Staging", "slug": "staging"}'

# Update an environment's name or config
curl -X PATCH http://localhost:3000/api/environments/{id} \
  -H "Content-Type: application/json" \
  -d '{"name": "Pre-prod"}'

# Delete (soft-delete) an environment - the default one cannot be deleted
curl -X DELETE http://localhost:3000/api/environments/{id}
```

## Backups and Point-in-Time Recovery (PITR)

Truss provides backup management through the dashboard and API. Backups use `pg_dump` under the hood, for Postgres servers up to version 18.

Backup files are kept in `/app/backups` in the API container. Docker Compose and Helm mount a volume there. The Kubernetes operator does not, so use its scheduled CloudNativePG backups instead. Copy files off the server as well: a backup on the same machine does not survive losing it.

### Creating a backup

```bash
curl -X POST http://localhost:3000/api/backups/snapshot \
  -H "Content-Type: application/json" \
  -d '{"label": "pre-migration-backup"}'
```

Up to 2 backups can run concurrently. Additional requests are queued or rejected.

!!! note "Admin session required"

    Creating, restoring, and deleting backups, like creating and deleting branches, require an
    admin dashboard session (a `truss_session` cookie for an admin identity). Listing and reading
    branches or backups do not.

A backup covers your organization's database and the main one, as two files.

### Scheduled backups

Turn on a schedule under **Database > Backups**, or through the API:

```bash
curl -X PUT http://localhost:3000/api/backups/schedule \
  -H "Content-Type: application/json" \
  -d '{"schedule": {"enabled": true, "frequency": "daily", "hour": 3, "retention_days": 7}}'
```

- **frequency** is `hourly`, `daily` or `weekly`. Weekly runs on Sunday.
- **hour** is in UTC, and is ignored for hourly backups.
- **retention_days** removes older scheduled backups. Manual ones, and the newest good scheduled one, are always kept.

A backup missed while the API was down runs when it starts again. With several API replicas only one takes each backup, so give them a shared `/app/backups` volume.

### Listing backups

```bash
curl http://localhost:3000/api/backups
```

Each backup entry includes:

- **label**: your descriptive name
- **size_bytes**: the backup file size
- **status**: `completed`, `running`, or `failed`
- **created_at**: timestamp

### Restoring from a backup

```bash
curl -X POST http://localhost:3000/api/backups/{id}/restore
```

Restore loads the backup into a **new branch database**, so your live database is never touched. When it is ready it appears under Branches, where you can inspect it or get its connection string. The result, including any error, is recorded in the audit log.

### Point-in-time recovery

To go back to any moment, not only to a backup, see [Point-in-Time Recovery](point-in-time-recovery.md). Truss can do that for a Postgres its Kubernetes operator runs. For a hosted Postgres, use your provider's restore.

## Full-Text Search

Truss includes a full-text search module built on PostgreSQL's native `tsvector` and `tsquery` capabilities. Set up search on any table with weighted columns, auto-updating triggers, and GIN indexes.

For the complete guide, see [Full-Text Search](search.md).

## Vectors (pgvector)

Truss supports pgvector for AI embedding storage and similarity search. Create vector collections, build HNSW or IVFFlat indexes, and run cosine/L2/inner-product similarity queries.

For the complete guide, see [Vectors](vectors.md).

## Database Roles Manager

The roles manager lets you view and manage PostgreSQL roles directly from the dashboard. Navigate to **Database > Roles** to see:

- All database roles with their attributes (LOGIN, SUPERUSER, CREATEDB, etc.)
- Role membership: which roles inherit from which
- Create new roles with specific privileges
- Alter or drop existing roles

```sql
-- Example: create a read-only role
CREATE ROLE app_readonly WITH LOGIN PASSWORD 'secret';
GRANT SELECT ON ALL TABLES IN SCHEMA public TO app_readonly;
```

## Table Partitioning Advisor

The partitioning advisor analyzes your tables and recommends partitioning strategies for large tables. It considers:

- **Row count**: tables above a configurable threshold are flagged
- **Table size**: large tables that would benefit from range or list partitioning
- **Common query patterns**: suggests partition keys based on date columns or category columns

Access it from **Database > Partitioning** in the dashboard.

## RLS advisor

The RLS advisor scans your `public` schema for tables that a client key could read without protection. It flags any table reachable by the `anon` / `authenticated` roles (a `GRANT` exists) that has RLS **disabled** or **no policy**: a public API key could otherwise read every row.

```bash
curl http://localhost:3000/api/advisor/rls \
  -H "Cookie: truss_session=your-session-token"
# { "ok": true, "scanned": 14, "findings": [] }
```

The endpoint requires an admin dashboard session. Each finding is reported at level `error` with the offending `table` and a `detail` describing the fix:

```json
{
  "ok": false,
  "scanned": 14,
  "findings": [
    {
      "level": "error",
      "rule": "rls-missing-on-exposed-table",
      "table": "public.profiles",
      "detail": "Reachable by the anon/authenticated client roles but RLS is DISABLED - every row is readable via a client key. Fix: ALTER TABLE ENABLE ROW LEVEL SECURITY, then add a policy."
    }
  ]
}
```

`ok` is `true` only when `findings` is empty. See [Data API authorization](authorization.md#data-api-authorization-row-level-security) for how the `anon` / `authenticated` roles map to API keys.

## RLS Debugger

The Row-Level Security debugger lets you test your RLS policies by running queries as a specific user or role. This is useful for verifying that policies work as expected before deploying.

From the dashboard:

1. Navigate to **Database > RLS Debugger**
2. Select a role (e.g., `authenticated`) or enter a user ID
3. Write a query in the editor
4. Execute: the query runs with `SET ROLE` and `set_config` applied, simulating that user's access

This helps catch policy gaps without needing to log in as different users.

## Index Usage Advisor

The index usage advisor queries PostgreSQL's `pg_stat_user_indexes` and `pg_stat_user_tables` to surface:

- **Unused indexes**: indexes with zero scans that waste disk space and slow down writes
- **Missing indexes**: tables with high sequential scan counts that would benefit from an index
- **Duplicate indexes**: indexes that cover the same columns as another index
- **Recommended actions**: `DROP INDEX` statements for unused indexes, `CREATE INDEX` suggestions for missing ones

Access it from **Database > Index Advisor** in the dashboard.

## Table Bloat Estimator

PostgreSQL tables accumulate bloat over time from UPDATE and DELETE operations. The bloat estimator queries `pgstattuple` or uses statistical estimation to show:

- **Dead tuple ratio**: percentage of dead rows in each table
- **Estimated bloat**: wasted disk space per table
- **Recommended action**: suggests `VACUUM FULL` or `pg_repack` for heavily bloated tables

Navigate to **Database > Bloat** in the dashboard to view the report.

## Foreign Data Wrappers (FDW)

Truss provides a UI for managing Foreign Data Wrappers, which let you query external databases as if they were local tables.

### Supported operations

- **Create foreign server**: configure connection to a remote PostgreSQL (or other) database
- **Create user mapping**: map local roles to remote credentials
- **Import foreign schema**: import tables from the remote server
- **Drop**: remove foreign servers, user mappings, and foreign tables

```sql
-- Example: connect to an external PostgreSQL
CREATE SERVER remote_db FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host 'remote-host', dbname 'analytics', port '5432');

CREATE USER MAPPING FOR current_user SERVER remote_db
  OPTIONS (user 'reader', password 'secret');

IMPORT FOREIGN SCHEMA public FROM SERVER remote_db INTO foreign_analytics;
```

Manage these from **Database > FDW** in the dashboard.

## External connections

Truss can save and connect to external Postgres databases, so you can point the workbench at
a database other than the one Truss itself runs on. Connection strings are **encrypted at
rest** (AES-256-GCM) and only ever returned with the password masked.

```bash
# List saved connections (passwords masked)
curl http://localhost:3000/api/connections

# Save a new connection
curl -X POST http://localhost:3000/api/connections \
  -H "Content-Type: application/json" \
  -d '{"name": "analytics-replica", "connection_url": "postgresql://reader:secret@db.example.com:5432/analytics"}'

# Delete a saved connection
curl -X DELETE http://localhost:3000/api/connections/{id}
```

## Slow Query Log

The slow query log surfaces long-running queries by querying `pg_stat_statements` (if the extension is enabled) or `pg_stat_activity`. It shows:

- **Query text**: the SQL statement (normalized)
- **Total time**: cumulative execution time
- **Mean time**: average execution time per call
- **Calls**: number of times the query has been executed
- **Rows**: average rows returned per call

Filter by minimum execution time to focus on the worst offenders. Access it from **Database > Slow Queries** in the dashboard.

## Performance Metrics

Truss collects and displays database performance metrics including:

- **p50 / p95 / p99 latency**: query execution time percentiles
- **Queries per second**: throughput over time
- **Active connections**: current connection count vs. pool maximum
- **Cache hit ratio**: percentage of reads served from shared buffers
- **Transaction rate**: commits and rollbacks per second

These metrics are computed from `pg_stat_database`, `pg_stat_statements`, and connection pool telemetry. View them from **Database > Performance** in the dashboard.

## Connection Snippets

=== "Direct"

    ```bash
    # DATABASE_URL
    DATABASE_URL="postgresql://user:password@host:5432/dbname"

    # psql CLI
    psql "postgresql://user:password@host:5432/dbname"

    # Connection Parameters
    PGHOST="host"
    PGPORT="5432"
    PGDATABASE="dbname"
    PGUSER="user"
    PGPASSWORD="password"
    ```

=== "ORMs"

    ```javascript
    // Prisma (.env)
    DATABASE_URL="postgresql://user:password@host:5432/dbname?pgbouncer=true"
    DIRECT_URL="postgresql://user:password@host:5432/dbname"

    // schema.prisma
    // datasource db {
    //   provider  = "postgresql"
    //   url       = env("DATABASE_URL")
    //   directUrl = env("DIRECT_URL")
    // }
    ```

    ```typescript
    // Drizzle ORM
    import { drizzle } from "drizzle-orm/node-postgres";
    import { Pool } from "pg";

    const pool = new Pool({ connectionString: DATABASE_URL });
    export const db = drizzle(pool);
    ```

    ```typescript
    // Kysely
    import { Kysely, PostgresDialect } from "kysely";
    import { Pool } from "pg";

    const db = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: DATABASE_URL }),
      }),
    });
    ```

=== "Frameworks"

    ```javascript
    // Node.js - pg
    import { Pool } from "pg";

    const pool = new Pool({
      host: "host",
      port: 5432,
      database: "dbname",
      user: "user",
      password: "password",
    });

    export default pool;
    ```

    ```go
    // Go - pgx
    import "github.com/jackc/pgx/v5/pgxpool"

    pool, err := pgxpool.New(ctx, DATABASE_URL)
    ```

    ```python
    # Python - SQLAlchemy
    from sqlalchemy import create_engine

    engine = create_engine(
        "postgresql+psycopg2://user:password@host:5432/dbname"
    )
    ```

    ```python
    # Python - psycopg2
    import psycopg2

    conn = psycopg2.connect(
        host="host", port=5432,
        dbname="dbname",
        user="user", password="password"
    )
    ```

    ```java
    // JDBC
    String url = "jdbc:postgresql://host:5432/dbname";
    Properties props = new Properties();
    props.setProperty("user", "user");
    props.setProperty("password", "password");
    Connection conn = DriverManager.getConnection(url, props);
    ```
