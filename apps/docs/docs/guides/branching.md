---
title: Database Branching & Backups
description: "Make a full copy of your Postgres database to test a migration, and create, schedule and restore backups, from the Truss dashboard or API."
---

!!! note "Signing in to `/api`"

    Samples that call `/api` leave out the session cookie and the `X-CSRF-Token` header that writes need.
    See [Call the dashboard API from a script](../api-reference/rest-api.md#call-the-dashboard-api-from-a-script).

Truss lets you create isolated copies of your database for testing, development, or migration verification. Branches are full PostgreSQL databases created from a template, giving you an exact copy of schema and data. Backups use `pg_dump`.

!!! note "Admin session required"

    Branch create/delete and backup snapshot/restore/delete require an admin dashboard session (a
    `truss_session` cookie for an admin identity). Switching to a branch does too. Listing branches and
    backups does not.

## Branching

### How It Works

A branch is a PostgreSQL database created with `CREATE DATABASE ... TEMPLATE`. This gives you a byte-for-byte copy of the source database at the point of creation, including all schemas, data, indexes, and extensions. The branch is completely isolated: changes to the branch do not affect the source.

Postgres cannot copy a database while others are connected to it, so creating a branch briefly cuts
the connections to the original.

### Create a Branch

=== "cURL"

    ```bash
    curl -X POST http://localhost:3000/api/branches \
      -H "Content-Type: application/json" \
      -d '{
        "label": "feature-user-profiles",
        "ttlHours": 24
      }'
    ```

=== "JavaScript"

    ```javascript
    const branch = await fetch(`${TRUSS_URL}/api/branches`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "feature-user-profiles",
        ttlHours: 24,
      }),
    }).then(r => r.json());

    console.log("Branch created:", branch.id, branch.branch_db);
    ```

=== "Python"

    ```python
    branch = requests.post(
        f"{TRUSS_URL}/api/branches",
        cookies=cookies,
        json={"label": "feature-user-profiles", "ttlHours": 24},
    ).json()

    print(f"Branch created: {branch['id']} ({branch['branch_db']})")
    ```

| Parameter | Description |
|-----------|-------------|
| `label` | Human-readable name (max 60 characters). Defaults to `branch_{timestamp}` |
| `ttlHours` | Stored with the branch. Nothing deletes the branch when the time is up yet |

The response includes the branch ID, database name, creation timestamp, and size.

### List Branches

```bash
curl http://localhost:3000/api/branches
```

Response:

```json
{
  "branches": [
    {
      "id": 1,
      "label": "feature-user-profiles",
      "branch_db": "truss_branch_feature_user_profiles_abc123",
      "status": "active",
      "size_bytes": 8421376,
      "ttl_hours": 24,
      "created_at": "2025-01-15T10:00:00Z"
    }
  ]
}
```

Each branch includes `size_bytes` computed via `pg_database_size()`.

### Switch to a Branch

From the dashboard, click on a branch to switch your active database connection. The SQL workbench, schema browser, ERD, and all database tools reflect the branch's state. You can run mutations freely without affecting the main database.

Switching needs an admin, and it changes the connection for everyone who uses this instance.

### Delete a Branch

```bash
curl -X DELETE http://localhost:3000/api/branches/1
```

The branch database is dropped entirely with `DROP DATABASE`. This action is irreversible.

### Delete branches yourself

Each branch is a full copy and uses as much disk as the original. Branches do not expire on their own
yet, even with `ttlHours`, so delete the ones you no longer need.

### Use Cases

- **Feature development**: branch before implementing a schema change, test it on the branch, then apply to production
- **Migration verification**: create a branch, run migrations on it, verify the result before running on the main database
- **Data exploration**: branch to run destructive queries (DELETE, TRUNCATE) without risk
- **Load testing**: branch to test performance under synthetic load without affecting production

Branches are unlimited in self-hosted Truss: create as many as your disk space allows.

---

## Backups

### Create a Backup

```bash
curl -X POST http://localhost:3000/api/backups/snapshot \
  -H "Content-Type: application/json" \
  -d '{"label": "pre-migration-backup"}'
```

Backups run `pg_dump` in the background. Up to 2 can run at once. A third request is refused.

### List Backups

```bash
curl http://localhost:3000/api/backups
```

Response:

```json
{
  "backups": [
    {
      "id": 1,
      "label": "pre-migration-backup",
      "status": "completed",
      "size_bytes": 52428800,
      "created_at": "2025-01-15T10:00:00Z"
    }
  ]
}
```

Backup statuses:

| Status | Meaning |
|--------|---------|
| `running` | The backup is currently running |
| `completed` | The backup finished successfully |
| `failed` | The backup encountered an error |

### Restore from a Backup

```bash
curl -X POST http://localhost:3000/api/backups/1/restore
```

Restore loads the backup into a **new branch database**, so your live database is never touched. When it is ready it appears under Branches, where you can inspect it or get its connection string. The result, including any error, is recorded in the audit log.

### Point-in-Time Recovery

To go back to any moment, see [Point-in-Time Recovery](point-in-time-recovery.md). It needs a Postgres that the Truss operator runs.

---

## Workflow: Safe Migration Deployment

Combining branches, backups, and migrations gives you a safe deployment workflow:

```bash
# 1. Create a backup before migration
curl -X POST http://localhost:3000/api/backups/snapshot \
  -H "Content-Type: application/json" \
  -d '{"label": "pre-v2-migration"}'

# 2. Create a branch to test the migration
curl -X POST http://localhost:3000/api/branches \
  -H "Content-Type: application/json" \
  -d '{"label": "test-v2-migration", "ttlHours": 4}'

# 3. Switch to the branch and run migrations
# (do this from the dashboard, or switch programmatically)

# 4. Run safety checks
curl -X POST http://localhost:3000/api/migrations/check

# 5. Apply migrations on the branch
curl -X POST http://localhost:3000/api/migrations/idempotent/run

# 6. Verify - run queries, check schema, test the app

# 7. If everything looks good:
#    - Switch back to main database
#    - Run migrations on production
#    - Delete the test branch

# 8. If something went wrong:
#    - Delete the branch (no harm done)
#    - Restore from backup if needed
```

---

## Dashboard

The **Database** panel provides:

- **Branches tab**: create, switch, and delete branches with size and TTL information
- **Backups tab**: create backups, view status, restore to a branch
- **Branch indicator**: when connected to a branch, the dashboard shows a banner indicating the active branch name

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/branches` | List active branches with sizes |
| `POST` | `/api/branches` | Create a new branch |
| `DELETE` | `/api/branches/:id` | Delete a branch (drops database) |
| `GET` | `/api/backups` | List all backups |
| `POST` | `/api/backups/snapshot` | Create a new backup |
| `POST` | `/api/backups/:id/restore` | Restore backup to a new branch |
