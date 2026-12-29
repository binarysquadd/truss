import { getPool, getPoolForDatabase, evictPool, getActiveDatabaseUrl, DEFAULT_DATABASE_URL } from "./state.js";
import logger from "./logger.js";

const log = logger.child({ module: "tenant-db" });

// ─── Cache: tenant_id → db_name (60s TTL) ───

const _dbNameCache = new Map(); // Map<tenantId, { dbName, ts }>
const CACHE_TTL_MS = 60_000;

function getCachedDbName(tenantId) {
  const entry = _dbNameCache.get(tenantId);
  if (entry && Date.now() - entry.ts < CACHE_TTL_MS) return entry.dbName;
  return null;
}

function setCachedDbName(tenantId, dbName) {
  _dbNameCache.set(tenantId, { dbName, ts: Date.now() });
}

export function clearDbNameCache(tenantId) {
  if (tenantId) _dbNameCache.delete(tenantId);
  else _dbNameCache.clear();
}

// ─── Lookup ───

/** Get the database name for a tenant. Returns null if not provisioned. */
export async function getTenantDbName(tenantId, { strict = false } = {}) {
  if (!tenantId) return null;

  const cached = getCachedDbName(tenantId);
  if (cached) return cached;

  const pool = getPool();
  if (!pool) return null;

  try {
    const { rows } = await pool.query(
      `SELECT db_name FROM truss_internal.tenant_databases WHERE tenant_id = $1 AND status = 'active' LIMIT 1`,
      [tenantId]
    );
    const dbName = rows[0]?.db_name || null;
    if (dbName) setCachedDbName(tenantId, dbName);
    return dbName;
  } catch (err) {
    log.error({ err: err.message, tenantId }, "Failed to look up tenant database");
    if (strict) throw err;
    return null;
  }
}

/** Get a connection pool for a tenant's database. Returns null if not provisioned. */
export async function getTenantPool(tenantId) {
  const dbName = await getTenantDbName(tenantId);
  if (!dbName) return null;
  return getPoolForDatabase(dbName);
}

// ─── Which database holds an organization's data ───
// Members share the database of the organization's owner. Without an organization it is your own.

const _orgOwnerCache = new Map(); // Map<orgId, { ownerId, ts }>

export async function dataTenantId(tenantId, orgId) {
  if (!orgId) return tenantId;
  const cached = _orgOwnerCache.get(orgId);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.ownerId;
  const { rows } = await getPool().query(`SELECT owner_tenant_id FROM truss_internal.organizations WHERE id = $1`, [orgId]);
  const ownerId = rows[0]?.owner_tenant_id || tenantId;
  _orgOwnerCache.set(orgId, { ownerId, ts: Date.now() });
  return ownerId;
}

const _provisioning = new Map(); // Map<tenantId, Promise<dbName|null>>
const PROVISION_RETRY_MS = 60_000;

/** Database name for a tenant, created on first use. Null means the main database: this login may not create others. */
export async function ensureTenantDatabase(tenantId) {
  if (!tenantId || tenantId === "local") return null;
  // The console was pointed at another server on purpose, so use that database.
  if (getActiveDatabaseUrl() !== DEFAULT_DATABASE_URL) return null;
  const existing = await getTenantDbName(tenantId, { strict: true });
  if (existing) return existing;
  if (!_provisioning.has(tenantId)) {
    const attempt = provisionTenantDatabase(tenantId).then(
      (dbName) => { _provisioning.delete(tenantId); return dbName; },
      (err) => {
        if (err.code !== "42501") { _provisioning.delete(tenantId); throw err; }
        setTimeout(() => _provisioning.delete(tenantId), PROVISION_RETRY_MS).unref();
        return null;
      }
    );
    _provisioning.set(tenantId, attempt);
  }
  return _provisioning.get(tenantId);
}

// ─── Provisioning ───

/** Generate a short, safe database name from a tenant ID. */
function makeTenantDbName(tenantId) {
  // Use first 12 chars of tenant UUID (hex-safe), prefixed
  const short = tenantId.replace(/-/g, "").slice(0, 12).toLowerCase();
  return `truss_t_${short}`;
}

const _creating = new Map();

/** Provision a new database for a tenant. Returns the db_name. Callers at the same time share one attempt. */
export function provisionTenantDatabase(tenantId) {
  if (!_creating.has(tenantId)) {
    _creating.set(tenantId, createTenantDatabase(tenantId).finally(() => _creating.delete(tenantId)));
  }
  return _creating.get(tenantId);
}

async function createTenantDatabase(tenantId) {
  const pool = getPool();
  if (!pool) throw new Error("Platform database not available");

  // Check if already provisioned
  const existing = await getTenantDbName(tenantId);
  if (existing) {
    log.info({ tenantId, dbName: existing }, "Tenant database already provisioned");
    return existing;
  }

  const dbName = makeTenantDbName(tenantId);
  log.info({ tenantId, dbName }, "Provisioning tenant database");

  try {
    // CREATE DATABASE cannot run inside a transaction, use simple query
    // The database name is generated from a validated UUID, safe for interpolation
    await pool.query(`CREATE DATABASE "${dbName}"`);
    log.info({ dbName }, "Database created");
  } catch (err) {
    // 42P04 = database already exists, 23505 = another server made it at this moment. Both are fine.
    if (err.code === "42P04" || err.code === "23505") {
      log.info({ dbName }, "Database already exists, continuing");
    } else {
      log.error({ err: err.message, dbName }, "Failed to create database");
      throw err;
    }
  }

  // Run baseline setup on the new database
  await runTenantBaseline(dbName);

  // Record in platform DB
  try {
    await pool.query(
      `INSERT INTO truss_internal.tenant_databases (tenant_id, db_name, status)
       VALUES ($1, $2, 'active')
       ON CONFLICT (db_name) DO UPDATE SET status = 'active', tenant_id = $1`,
      [tenantId, dbName]
    );
  } catch (err) {
    log.error({ err: err.message, tenantId, dbName }, "Failed to record tenant database");
    throw err;
  }

  setCachedDbName(tenantId, dbName);
  log.info({ tenantId, dbName }, "Tenant database provisioned");
  return dbName;
}

// Two servers can set up the same database at once, and CREATE ... IF NOT EXISTS does not cover that.
const SETUP_LOCK = `SELECT pg_advisory_xact_lock(hashtext('truss_internal.baseline'));`;

/** Run baseline SQL on a fresh tenant database (extensions, config). */
async function runTenantBaseline(dbName) {
  const tenantPool = getPoolForDatabase(dbName);
  if (!tenantPool) throw new Error(`Could not get pool for ${dbName}`);

  try {
    await tenantPool.query(`
      ${SETUP_LOCK}
      -- Enable commonly-used extensions
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
      CREATE EXTENSION IF NOT EXISTS "pg_trgm";
      CREATE EXTENSION IF NOT EXISTS "pgcrypto";
      -- Holds the realtime, webhook and search trigger functions
      CREATE SCHEMA IF NOT EXISTS truss_internal;
    `);
    // pgvector may not be available on all installations — try but don't fail
    try {
      await tenantPool.query(`${SETUP_LOCK} CREATE EXTENSION IF NOT EXISTS "vector"`);
    } catch {
      log.warn({ dbName }, "pgvector extension not available — skipping");
    }
    // Query stats for the slow-query view. Only useful when the library is preloaded.
    try {
      const { rows } = await tenantPool.query(`SHOW shared_preload_libraries`);
      if (rows[0]?.shared_preload_libraries?.includes("pg_stat_statements")) {
        await tenantPool.query(`${SETUP_LOCK} CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
      }
    } catch (err) {
      log.warn({ dbName, err: err.message }, "pg_stat_statements not enabled, slow-query stats unavailable");
    }
    await setupTenantRls(tenantPool, dbName);
    log.info({ dbName }, "Tenant baseline applied");
  } catch (err) {
    log.error({ err: err.message, dbName }, "Failed to apply tenant baseline");
    throw err;
  }
}

/**
 * Set up the RLS role model in a tenant database (Supabase-style):
 *   - anon          : public/embeddable key — RLS applies, SELECT-only by default
 *   - authenticated : logged-in user (anon key + a verified Kratos JWT) — RLS applies, full DML
 *   - service_role  : runs as the DB owner (this login role) and bypasses non-FORCE RLS
 * The data-plane (/v1/db, /v1/rpc) SET ROLEs to anon/authenticated so tenant RLS policies are
 * enforced; without a policy, RLS denies (default-deny). Roles are cluster-wide, so creation is
 * idempotent. Needs CREATEROLE on the login role (the operator grants it via CNPG postInitSQL;
 * self-hosters on a superuser DATABASE_URL get it for free). If creation is not permitted we log
 * loudly and leave the roles absent — applyRlsContext then FAILS CLOSED, never silently as owner.
 */
export async function setupTenantRls(pool, dbName) {
  try {
    // Create the two non-owner roles (idempotent; ignore "already exists").
    await pool.query(`
      DO $$ BEGIN
        CREATE ROLE anon NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        CREATE ROLE authenticated NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    // Let the login (owner) role switch into them, and give them schema access.
    // Table privileges are granted so that RLS — not a missing GRANT — is the gate.
    await pool.query(`
      ${SETUP_LOCK}
      GRANT anon, authenticated TO CURRENT_USER;
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO authenticated;
    `);
    log.info({ dbName }, "RLS roles (anon/authenticated) ready");
  } catch (err) {
    // 42501 = insufficient_privilege (no CREATEROLE). Don't fail provisioning, but make it loud:
    // the data-plane fails closed until the roles exist.
    log.error(
      { err: err.message, code: err.code, dbName },
      "RLS role setup failed — anon/authenticated absent; data-plane will reject until the login role has CREATEROLE (operator grants this via CNPG postInitSQL)"
    );
  }
}

/** Soft-delete a tenant database (mark as deleted, evict pool). */
export async function dropTenantDatabase(tenantId) {
  const pool = getPool();
  if (!pool) return;

  const dbName = await getTenantDbName(tenantId);
  if (!dbName) return;

  log.info({ tenantId, dbName }, "Soft-deleting tenant database");

  // Evict pool from cache
  evictPool(dbName);
  clearDbNameCache(tenantId);

  // Mark as deleted (don't actually DROP — admin can recover)
  await pool.query(
    `UPDATE truss_internal.tenant_databases SET status = 'deleted' WHERE tenant_id = $1`,
    [tenantId]
  );
}

/** List all active tenant databases (for admin). */
export async function listTenantDatabases() {
  const pool = getPool();
  if (!pool) return [];

  const { rows } = await pool.query(
    `SELECT td.*, t.email, t.display_name, t.plan
     FROM truss_internal.tenant_databases td
     LEFT JOIN truss_internal.tenants t ON t.id = td.tenant_id
     WHERE td.status = 'active'
     ORDER BY td.created_at`
  );
  return rows;
}
