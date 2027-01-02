import path from "node:path";
import { mkdir, rm, stat } from "node:fs/promises";
import { getPool, getPoolForDatabase } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { runPgTool } from "./pg-tools.js";
import { ensureTenantDatabase } from "./tenant-db.js";
import logger from "./logger.js";
import { countBackup } from "./metrics.js";

const log = logger.child({ module: "backups" });

export const BACKUP_DIR = path.resolve("backups");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CHECK_EVERY_MS = 60_000;

/** Returns a clean schedule, or throws with a message for the user. */
export function parseSchedule(input) {
  const frequency = String(input?.frequency ?? "daily");
  const hour = Number(input?.hour ?? 3);
  const retention = Number(input?.retention_days ?? 7);
  if (!["hourly", "daily", "weekly"].includes(frequency)) throw new Error("frequency must be hourly, daily or weekly.");
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("hour must be a whole number from 0 to 23.");
  if (!Number.isInteger(retention) || retention < 1 || retention > 365) throw new Error("retention_days must be a whole number from 1 to 365.");
  return { enabled: input?.enabled === true, frequency, hour, retention_days: retention };
}

/** The latest time at or before now when a backup was due (UTC). Weekly means Sunday. */
export function lastDueSlot({ frequency, hour }, now = new Date()) {
  if (frequency === "hourly") return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const slot = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour));
  if (slot > now) slot.setTime(slot.getTime() - DAY_MS);
  if (frequency === "weekly") slot.setTime(slot.getTime() - slot.getUTCDay() * DAY_MS);
  return slot;
}

/** A tenant's own database, plus the main one (accounts, permissions, settings) on a single-instance install. */
export async function databasesToBackUp(tenantDbName) {
  const { rows } = await getPool().query("select current_database() as db");
  const main = rows[0].db;
  if (!tenantDbName) return [main];
  return process.env.TRUSS_MULTI_TENANT === "true" ? [tenantDbName] : [tenantDbName, main];
}

/** Records a backup, or returns null when another API replica already took this slot. */
export async function recordBackup({ dbName, tenantId, slot = null }) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const { rows } = await getPool().query(
    `insert into truss_internal.backups (filename, status, tenant_id, db_name, schedule_slot)
     values ($1, 'running', $2, $3, $4) on conflict do nothing returning *`,
    [`truss_backup_${dbName}_${timestamp}.sql`, tenantId, dbName, slot]
  );
  return rows[0] || null;
}

/** Writes the dump for a recorded backup and stores the result. Returns true on success. */
export async function runBackup(backup) {
  const filePath = path.join(BACKUP_DIR, backup.filename);
  try {
    await mkdir(BACKUP_DIR, { recursive: true });
    await runPgTool("pg_dump", getPool(), backup.db_name, ["-F", "p", "-f", filePath]);
    const { size } = await stat(filePath);
    await getPool().query(
      `update truss_internal.backups set status = 'completed', size_bytes = $1, completed_at = now() where id = $2`,
      [size, backup.id]
    );
    countBackup(true);
    return true;
  } catch (error) {
    log.error({ err: error.message, backupId: backup.id, database: backup.db_name }, "backup failed");
    countBackup(false);
    await rm(filePath, { force: true }).catch(() => {});
    await getPool()
      .query(`update truss_internal.backups set status = 'failed', completed_at = now() where id = $1`, [backup.id])
      .catch((err) => log.error({ err: err.message, backupId: backup.id }, "could not record the backup result"));
    return false;
  }
}

/** Removes scheduled backups past their retention. Manual ones and the newest good one always stay. */
async function pruneScheduled(tenantId, dbName, retentionDays) {
  const { rows } = await getPool().query(
    `delete from truss_internal.backups b
     where b.schedule_slot is not null and b.tenant_id is not distinct from $1 and b.db_name = $2
       and b.status <> 'running' and b.created_at < now() - interval '1 day' * $3
       and b.id is distinct from (
         select id from truss_internal.backups
         where schedule_slot is not null and tenant_id is not distinct from $1 and db_name = $2 and status = 'completed'
         order by created_at desc limit 1)
     returning filename`,
    [tenantId, dbName, retentionDays]
  );
  for (const { filename } of rows) await rm(path.join(BACKUP_DIR, filename), { force: true });
  if (rows.length) log.info({ database: dbName, removed: rows.length }, "old scheduled backups removed");
}

let _checking = false;

export async function runDueBackups(now = new Date()) {
  if (_checking || !getPool()) return;
  _checking = true;
  try {
    await ensureInternalSchema();
    // A replica that stopped mid-dump leaves its row behind.
    await getPool().query(
      `update truss_internal.backups set status = 'failed', completed_at = now()
       where status = 'running' and filename like 'truss_backup_%' and created_at < now() - interval '12 hours'`
    );
    const { rows } = await getPool().query(
      `select tenant_id, value, updated_at from truss_internal.billing_config where key = 'backup_schedule'`
    );
    for (const row of rows) {
      try { await runSchedule(row, now); }
      catch (error) { log.error({ err: error.message, tenantId: row.tenant_id }, "scheduled backup could not run"); }
    }
  } catch (error) {
    log.error({ err: error.message }, "backup schedules could not be checked");
  } finally {
    _checking = false;
  }
}

async function runSchedule({ tenant_id: tenantId, value, updated_at: savedAt }, now) {
  const saved = JSON.parse(value);
  const schedule = parseSchedule(saved);
  if (!schedule.enabled) return;
  const slot = lastDueSlot(schedule, now);
  if (slot < savedAt) return; // due before the schedule was saved

  const tenantDb = saved.db_name ?? (await ensureTenantDatabase(tenantId));
  for (const dbName of await databasesToBackUp(tenantDb)) {
    const backup = await recordBackup({ dbName, tenantId, slot });
    if (!backup) continue;
    if (await runBackup(backup)) {
      log.info({ database: dbName, slot }, "scheduled backup completed");
      await pruneScheduled(tenantId, dbName, schedule.retention_days);
    }
  }
}

export function startBackupScheduler() {
  runDueBackups();
  setInterval(runDueBackups, CHECK_EVERY_MS).unref();
}

// ─── Moving tables from the main database into the organization's own one ───
// Before 0.5 the console wrote to the main database while API keys used the organization's.

const SYSTEM_SCHEMAS = ["truss_internal", "truss_queue", "truss_queue_engine", "keto", "hydra", "auth", "storage"];
// Accounts live in the main database's public schema (Ory Kratos).
const ACCOUNT_TABLES = [
  "continuity_containers", "courier_message_dispatches", "courier_messages", "identities", "identity_credential_identifiers",
  "identity_credential_types", "identity_credentials", "identity_login_codes", "identity_recovery_addresses",
  "identity_recovery_codes", "identity_recovery_tokens", "identity_registration_codes", "identity_verifiable_addresses",
  "identity_verification_codes", "identity_verification_tokens", "networks", "schema_migration", "selfservice_errors",
  "selfservice_login_flows", "selfservice_recovery_flows", "selfservice_registration_flows", "selfservice_settings_flows",
  "selfservice_verification_flows", "session_devices", "session_token_exchanges", "sessions",
];

// Someone whose accounts live elsewhere may have their own table called "sessions".
async function accountTablesIn(pool) {
  const { rows } = await pool.query(`select to_regclass('public.selfservice_login_flows') is not null and to_regclass('public.schema_migration') is not null as here`);
  return rows[0].here ? ACCOUNT_TABLES : [];
}

async function listTables(pool) {
  const { rows } = await pool.query(
    `select n.nspname as schema, c.relname as name
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and n.nspname <> all($1)
       and not (n.nspname = 'public' and (c.relname = any($2) or c.relname = 'pgmigrations'))
       and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
     order by 1, 2`,
    [SYSTEM_SCHEMAS, await accountTablesIn(pool)]
  );
  return rows;
}

/** pg_dump options that leave out accounts, permissions and settings kept in the main database. */
export const skipSystemTables = async (pool) => [
  ...SYSTEM_SCHEMAS.flatMap((s) => ["-N", s]),
  ...[...(await accountTablesIn(pool)), "pgmigrations"].flatMap((t) => ["-T", `public.${t}`]),
  "-T", "public.pgmigrations_id_seq",
];

/** Tables still in the main database that the console no longer shows. */
export async function tablesToMove(dbName) {
  if (!dbName) return [];
  const { rows } = await getPool().query(
    `select 1 from truss_internal.billing_config where key = 'tables_moved_to' and tenant_id is null`
  );
  return rows.length ? [] : listTables(getPool());
}

/** Copies them in one transaction. The originals are left as they are. */
export async function moveTables(dbName) {
  const source = getPool();
  const target = getPoolForDatabase(dbName);
  const tables = await tablesToMove(dbName);
  if (tables.length === 0) return { tables: [], conflicts: [] };

  const taken = new Set((await listTables(target)).map((t) => `${t.schema}.${t.name}`));
  const conflicts = tables.map((t) => `${t.schema}.${t.name}`).filter((t) => taken.has(t));
  if (conflicts.length) return { tables: [], conflicts };

  const { rows: extensions } = await source.query(`select extname from pg_extension`);
  for (const { extname } of extensions) {
    await target.query(`create extension if not exists "${extname}"`)
      .catch((err) => log.warn({ extension: extname, err: err.message }, "extension not available in the new database"));
  }
  // Realtime, webhook and search triggers call functions kept in truss_internal, which is not copied.
  await target.query(`create schema if not exists truss_internal`);
  const { rows: functions } = await source.query(
    `select pg_get_functiondef(p.oid) as def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'truss_internal' and p.prorettype = 'trigger'::regtype`
  );
  for (const { def } of functions) await target.query(def);

  const { rows: [{ db: mainDb }] } = await source.query("select current_database() as db");
  await mkdir(BACKUP_DIR, { recursive: true });
  const filePath = path.join(BACKUP_DIR, `move_${dbName}_${Date.now()}.sql`);
  const skip = await skipSystemTables(source);
  try {
    await runPgTool("pg_dump", source, mainDb, ["-F", "p", "--no-publications", "--no-subscriptions", ...skip, "-f", filePath]);
    await runPgTool("psql", source, dbName, ["-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", filePath]);
  } finally {
    await rm(filePath, { force: true });
  }
  await source.query(
    `insert into truss_internal.billing_config (key, value, updated_at) values ('tables_moved_to', $1, now())`, [dbName]
  );
  return { tables: tables.map((t) => `${t.schema}.${t.name}`), conflicts: [] };
}
