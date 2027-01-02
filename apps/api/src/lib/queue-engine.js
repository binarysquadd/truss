// One pg-boss engine for each database that has queues. Nothing runs for the others.
import pg from "pg";
import { PgBoss } from "pg-boss";
import { getPool, getPoolForDatabase, getActiveDatabaseUrl } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { ENGINE_SCHEMA, QUEUE_SCHEMA, IDENTITY_SQL, INSTALL_SQL } from "./queue-schema.js";
import logger from "./logger.js";

const log = logger.child({ module: "queues" });
const CHECK_SECONDS = 5;
const SWEEP_BATCH = 1000;
// Set by the operator. A point-in-time copy of a whole server cannot be told apart from inside.
const RESTORED_FROM = process.env.TRUSS_RESTORED_FROM || null;
const _engines = new Map(); // database name, "" for the main one -> Promise<engine>

const E = ENGINE_SCHEMA;
const Q = QUEUE_SCHEMA;
export const dbKey = (dbName) => dbName || "";

/** What pg-boss runs its statements on: a pool, or one client inside a transaction. */
export const wrap = (client) => ({ executeSql: (text, values) => client.query(text, values) });

// Pools can be closed when many databases are in use, so look it up each time.
export const queuePool = (dbName) => (dbName ? getPoolForDatabase(dbName) : getPool());

export async function inTransaction(dbName, fn) {
  const client = await queuePool(dbName).connect();
  try {
    await client.query("begin");
    const result = await fn(client, wrap(client));
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Index builds on a large queue take longer than the limit of the shared pools. */
function maintenancePool(dbName) {
  const url = new URL(getActiveDatabaseUrl());
  if (dbName) url.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 10_000, keepAlive: true, application_name: "truss-queues" });
  pool.on("error", (err) => log.warn({ database: dbName || "main", err: err.message }, "queue connection lost"));
  return pool;
}

async function startEngine(dbName) {
  const pool = maintenancePool(dbName);
  const where = { database: dbName || "main" };
  let boss;
  try {
    const installed = await pool.query(`select to_regclass('${Q}.meta') is not null as yes`);
    let held = false;
    if (installed.rows[0].yes) {
      const { rows } = await pool.query(
        `update ${Q}.meta set held_since = coalesce(held_since, case when identity <> ${IDENTITY_SQL} or restored_from is distinct from coalesce($1::text, restored_from) then now() end),
           identity = ${IDENTITY_SQL}, restored_from = coalesce($1::text, restored_from) returning held_since`, [RESTORED_FROM]
      );
      held = Boolean(rows[0]?.held_since);
    }
    boss = new PgBoss({
      db: wrap(pool), schema: E, schedule: false, supervise: !held,
      superviseIntervalSeconds: CHECK_SECONDS, monitorIntervalSeconds: CHECK_SECONDS,
    });
    boss.on("error", (err) => log.error({ ...where, err: err.message }, "queue engine error"));
    boss.on("warning", (warning) => log.warn({ ...where, warning: warning.message }, "queue engine warning"));
    await boss.start();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`select pg_advisory_xact_lock(hashtext('${Q}.install'))`);
      await client.query(INSTALL_SQL);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const engine = { dbName: dbName || null, boss, pool, held, timer: null, sweeping: null, lastSweepAt: Date.now() };
    if (held) log.warn(where, "queues are on hold: this database was restored or copied");
    else scheduleSweep(engine);
    _ready.add(engine);
    return engine;
  } catch (err) {
    await boss?.stop({ graceful: false, close: false }).catch(() => {});
    await pool.end().catch(() => {});
    throw err;
  }
}

async function stopEngine(engine) {
  engine.stopped = true;
  _ready.delete(engine);
  clearTimeout(engine.timer);
  await engine.sweeping?.catch(() => {});
  await engine.boss.stop({ graceful: false, close: false }).catch(() => {});
  await engine.pool.end().catch(() => {});
}

/** The running engine of a database that has queues, or null. Another API server may have made the first queue. */
export async function engineFor(dbName) {
  const key = dbKey(dbName);
  if (_engines.has(key)) return _engines.get(key);
  await ensureInternalSchema();
  const { rows } = await getPool().query(`select 1 from truss_internal.queue_databases where db_name = $1`, [key]);
  return rows.length ? ensureEngine(dbName) : null;
}

/** Starts the engine, and remembers the database so it starts again with the API. */
export async function ensureEngine(dbName) {
  const key = dbKey(dbName);
  if (!_engines.has(key)) {
    const starting = (async () => {
      await ensureInternalSchema();
      const engine = await startEngine(dbName);
      await getPool().query(`insert into truss_internal.queue_databases (db_name) values ($1) on conflict do nothing`, [key]);
      return engine;
    })();
    _engines.set(key, starting);
    starting.catch(() => { if (_engines.get(key) === starting) _engines.delete(key); });
  }
  return _engines.get(key);
}

/** Start engines for databases that got queues, through this API server or another one. */
export async function syncEngines() {
  if (!getPool()) return;
  await ensureInternalSchema();
  const { rows } = await getPool().query(
    `select q.db_name from truss_internal.queue_databases q
     where q.db_name = '' or (exists (select 1 from pg_database d where d.datname = q.db_name and d.datallowconn)
       and not exists (select 1 from truss_internal.tenant_databases t where t.db_name = q.db_name and t.status <> 'active')
       and not exists (select 1 from truss_internal.branches b where b.branch_db = q.db_name))`
  );
  const wanted = new Set(rows.map((r) => r.db_name));
  for (const key of wanted) {
    await ensureEngine(key || null).catch((err) => log.error({ database: key || "main", err: err.message }, "queues could not start, trying again soon"));
  }
  for (const [key, starting] of [..._engines]) {
    const engine = await starting.catch(() => null);
    if (wanted.has(key) && !(engine?.held && await releasedElsewhere(engine))) continue;
    _engines.delete(key);
    await starting.then(stopEngine, () => {});
  }
}

/** Someone resumed this database through another API server. */
async function releasedElsewhere(engine) {
  const { rows } = await engine.pool.query(`select held_since is null as yes from ${Q}.meta`).catch(() => ({ rows: [] }));
  return Boolean(rows[0]?.yes);
}

/** Engines that are ready now, without waiting for the others. */
const _ready = new Set();
export const readyEngines = () => [..._ready];

export const runningEngines = async () => (await Promise.allSettled([..._engines.values()])).filter((r) => r.status === "fulfilled").map((r) => r.value);

export async function stopEngines() {
  const engines = await runningEngines();
  _engines.clear();
  await Promise.all(engines.map(stopEngine));
}

/** After a restore the owner decides: deliver what is waiting, or remove it first. */
export async function resumeEngine(dbName, { clear = false } = {}) {
  const engine = await engineFor(dbName);
  if (!engine?.held) return false;
  const client = await engine.pool.connect();
  try {
    await client.query("begin");
    if (clear) await client.query(`delete from ${E}.job where state < 'completed'`);
    // Time spent in the backup must not count as waiting time.
    await client.query(
      `update ${E}.job j set start_after = greatest(j.start_after, now()), keep_until = greatest(j.start_after, now()) + e.retention_seconds * interval '1s'
       from ${E}.queue e where e.name = j.name and j.state < 'active'`
    );
    await client.query(`update ${Q}.meta set held_since = null, last_alive_at = now()`);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  _engines.delete(dbKey(dbName));
  await stopEngine(engine);
  await ensureEngine(dbName);
  return true;
}

// ─── Every few seconds: what pg-boss does not do for us ───

function scheduleSweep(engine) {
  if (engine.stopped) return;
  engine.timer = setTimeout(() => {
    engine.sweeping = sweep(engine)
      .then(() => { engine.lastSweepAt = Date.now(); })
      .catch((err) => log.warn({ database: engine.dbName || "main", err: err.message }, "queue check failed, trying again"))
      .finally(() => scheduleSweep(engine));
  }, CHECK_SECONDS * 1000);
  engine.timer.unref();
}

// How long the oldest message that can run has waited. The engine itself counts this only with its history turned on.
const waited = (state) => `(select j.start_after from ${E}.job j where j.name = q.name and j.state = '${state}' and not j.blocked order by j.start_after limit 1)`;
export const OLDEST_SQL = `greatest(0, coalesce(extract(epoch from now() - least(${waited("created")}, ${waited("retry")})), 0))::int`;

const STATS_SQL = `
  select q.name, e.ready_count as waiting, e.deferred_count as scheduled, e.active_count as in_progress, e.failed_count as dead,
    case when e.paused_on is null then ${OLDEST_SQL} else 0 end as oldest, q.expired_total::float8 as expired,
    case when q.push is null then null when q.push_disabled_reason is not null then 2 when q.push_resume_at > now() then 1 else 0 end as push
  from ${Q}.queues q join ${E}.queue e on e.name = q.name`;

/** Messages nobody took in time become dead, with the reason. Finished ones are removed after their retention. */
export async function sweep(engine) {
  const { rows: queues } = await engine.pool.query(`update ${Q}.meta set last_alive_at = now() where held_since is null returning (select jsonb_agg(q) from ${Q}.queues q) as list`);
  for (const q of queues[0]?.list ?? []) {
    await expireWaiting(engine, q);
    await engine.pool.query(
      `delete from ${E}.job where name = $1 and id in (
         select id from ${E}.job where name = $1 and state = 'completed' and completed_on < now() - $2 * interval '1s' order by completed_on limit ${SWEEP_BATCH})`,
      [q.name, q.done_retention_seconds]
    );
  }
  const { rows: stats } = await engine.pool.query(STATS_SQL);
  engine.stats = stats;
  await engine.pool.query(`delete from ${Q}.attempts where created_at < now() - interval '30 days'`);
}

// One index lookup for each kind of waiting message, so a large backlog costs nothing.
export const EXPIRED_SQL = ["state = 'created' and not blocked", "state = 'created' and blocked", "state = 'retry' and not blocked", "state = 'retry' and blocked"]
  .map((kind) => `(select id, created_on from ${E}.job where name = $1 and ${kind} and start_after < now() - $2 * interval '1s' order by start_after limit ${SWEEP_BATCH})`).join(" union all ");

async function expireWaiting(engine, q) {
  const { rows } = await engine.pool.query(
    `select id from (${EXPIRED_SQL}) j order by created_on, id limit ${SWEEP_BATCH}`,
    [q.name, q.message_ttl_seconds]
  );
  if (!rows.length) return;
  const ids = rows.map((r) => r.id).sort();
  const client = await engine.pool.connect();
  try {
    await client.query("begin");
    const { rows: locked } = await client.query(
      `update ${E}.job set retry_limit = 0 where name = $1 and id in (select id from ${E}.job where name = $1 and id = any($2) and state < 'active' order by id for update skip locked) returning id`,
      [q.name, ids]
    );
    const { affected } = await engine.boss.fail(q.name, locked.map((r) => r.id), { reason: "expired", error: "Nobody took this message in time." }, { db: wrap(client) });
    await client.query(`update ${Q}.queues set expired_total = expired_total + $2 where name = $1`, [q.name, affected]);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
