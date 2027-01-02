// Database access for connected AI agents. The main login is often a superuser, and SET ROLE can
// be undone from inside a query, so every agent query gets its own short-lived login instead:
//   1. create a login that belongs to the read or the write group, valid for one connection
//   2. connect, then forbid further logins before any of the agent's SQL runs
//   3. drop the login when the query is done
import crypto from "node:crypto";
import pg from "pg";
import { getActiveDatabaseUrl, getPool, getPoolForDatabase, QUERY_TIMEOUT_MS } from "./state.js";
import logger from "./logger.js";

const log = logger.child({ module: "agent-db" });

const GROUPS = { read: "truss_agent_read", write: "truss_agent_write" };
const LOGIN_PREFIX = "truss_agent_s_";
const MAX_RUNNING_PER_AGENT = 5;
const running = new Map(); // grant id -> open connections

const fail = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

async function ensureGroups(pool) {
  for (const group of Object.values(GROUPS)) {
    await pool.query(`DO $$ BEGIN CREATE ROLE ${group} NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
  }
}

// Grants only what is missing, so new tables work at once and an unchanged database is not touched.
async function syncGrants(pool) {
  const { rows } = await pool.query(`
    with schemas as (
      select oid, nspname from pg_namespace
      where nspname !~ '^pg_' and nspname not in ('information_schema', 'truss_internal')
    ), wanted as (
      select g.role, 'USAGE' as privileges, 'SCHEMA' as kind, s.oid, quote_ident(s.nspname) as name,
             has_schema_privilege(g.role, s.oid, 'USAGE') as present
      from schemas s cross join unnest(array['${GROUPS.read}', '${GROUPS.write}']) as g(role)
      union all
      select w.role, w.privileges, 'TABLE', c.oid, format('%I.%I', s.nspname, c.relname),
             (select bool_and(has_table_privilege(w.role, c.oid, p)) from unnest(string_to_array(w.privileges, ', ')) p)
      from pg_class c join schemas s on s.oid = c.relnamespace
      cross join (values ('${GROUPS.read}', 'SELECT'), ('${GROUPS.write}', 'SELECT, INSERT, UPDATE, DELETE')) as w(role, privileges)
      where c.relkind in ('r', 'p', 'v', 'm', 'f')
      union all
      select '${GROUPS.write}', 'USAGE, SELECT', 'SEQUENCE', c.oid, format('%I.%I', s.nspname, c.relname),
             has_sequence_privilege('${GROUPS.write}', c.oid, 'USAGE') and has_sequence_privilege('${GROUPS.write}', c.oid, 'SELECT')
      from pg_class c join schemas s on s.oid = c.relnamespace where c.relkind = 'S'
    )
    select role, privileges, kind, name from wanted where not present`);
  for (const g of rows) {
    // A table can be dropped, or belong to someone who may not share it. The rest must still work.
    await pool.query(`GRANT ${g.privileges} ON ${g.kind} ${g.name} TO ${g.role}`)
      .catch((err) => log.warn({ err: err.message, object: g.name }, "could not share an object with agents"));
  }
  const { rows: open } = await pool.query(
    `select nspname from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'
       and has_schema_privilege('${GROUPS.write}', oid, 'CREATE') limit 1`);
  return { openSchema: open[0]?.nspname || null };
}

// Runs a fixed statement with its values passed on the side. Building the text each time would fill
// the slow-query statistics with one entry per login, and put passwords into the server's logs.
async function runWithValues(pool, values, statement) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [key, value] of Object.entries(values)) await client.query("SELECT set_config($1, $2, true)", [`truss_agent.${key}`, value]);
    await client.query(statement);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const value = (key) => `current_setting('truss_agent.${key}')`;
const createSql = (extra) => `DO $$ BEGIN
  EXECUTE format('CREATE ROLE %I LOGIN ${extra} PASSWORD %L VALID UNTIL %L CONNECTION LIMIT 1 IN ROLE %I', ${value("login")}, ${value("password")}, now() + interval '1 minute', ${value("group")});
END $$`;
const CLOSE_SQL = `DO $$ BEGIN EXECUTE format('ALTER ROLE %I NOLOGIN PASSWORD NULL', ${value("login")}); END $$`;
const DROP_SQL = `DO $$ BEGIN EXECUTE format('DROP ROLE IF EXISTS %I', ${value("login")}); END $$`;
const HAND_OVER_SQL = `DO $$ BEGIN
  EXECUTE format('REASSIGN OWNED BY %I TO CURRENT_USER', ${value("login")});
  EXECUTE format('DROP OWNED BY %I', ${value("login")});
END $$`;

async function createLogin(pool, group, login, password) {
  const values = { login, password, group };
  try {
    // The same view of the data as a service_role key.
    await runWithValues(pool, values, createSql("BYPASSRLS"));
  } catch (err) {
    if (err.code !== "42501") throw err;
    await runWithValues(pool, values, createSql(""));
  }
}

async function dropLogin(pool, login) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runWithValues(pool, { login }, DROP_SQL);
    } catch (err) {
      if (attempt === 5) return log.warn({ err: err.message }, "could not drop an agent login yet");
      // The session left something behind. Temporary tables go away with it; the main login keeps the rest.
      await runWithValues(pool, { login }, HAND_OVER_SQL).catch(() => {});
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function open(dbName, level, grantId) {
  const giveUp = Date.now() + QUERY_TIMEOUT_MS;
  while ((running.get(grantId) || 0) >= MAX_RUNNING_PER_AGENT) {
    if (Date.now() > giveUp) throw fail("Too many queries are running for this agent. Wait for one to finish.", 429);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  running.set(grantId, (running.get(grantId) || 0) + 1);
  const done = () => { const n = running.get(grantId) - 1; if (n > 0) running.set(grantId, n); else running.delete(grantId); };

  const owner = getPoolForDatabase(dbName);
  const name = `${LOGIN_PREFIX}${crypto.randomBytes(10).toString("hex")}`;
  const password = crypto.randomBytes(24).toString("hex");
  let created = false;
  try {
    await ensureGroups(owner);
    const { openSchema } = await syncGrants(owner);
    if (level === "write" && openSchema) {
      throw fail(`Agents cannot write to this database yet: anyone may create objects in schema "${openSchema}". Run: REVOKE CREATE ON SCHEMA "${openSchema}" FROM PUBLIC;`, 409);
    }
    await createLogin(owner, GROUPS[level], name, password);
    created = true;
    const url = new URL(getActiveDatabaseUrl());
    url.pathname = `/${dbName}`;
    url.username = name;
    url.password = password;
    const client = new pg.Client({ connectionString: url.toString(), query_timeout: 35_000, statement_timeout: 30_000, connectionTimeoutMillis: QUERY_TIMEOUT_MS });
    client.on("error", () => {});
    await client.connect();
    await runWithValues(owner, { login: name }, CLOSE_SQL);
    if (level === "read") await client.query("SET default_transaction_read_only = on");
    let released = false;
    client.release = () => {
      if (released) return;
      released = true;
      // Ends a query that is still running, and with it the session.
      owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [name])
        .catch(() => {})
        .then(() => client.end().catch(() => {}))
        .then(() => dropLogin(owner, name))
        .finally(done);
    };
    return client;
  } catch (err) {
    if (created) await dropLogin(owner, name);
    done();
    if (err.code === "42501") {
      log.error({ err: err.message }, "agent database login failed");
      throw fail("Agents cannot use this database: the database login of Truss may not create roles (CREATEROLE).", 503);
    }
    throw err;
  }
}

/** Looks like a pg pool, but every connection is a restricted login of its own. */
export function agentPool(dbName, level, grantId) {
  const connect = () => open(dbName, level, grantId);
  return {
    connect,
    async query(...args) {
      const client = await connect();
      try { return await client.query(...args); } finally { client.release(); }
    },
  };
}

/** Removes logins left behind by a crash. */
export async function dropStaleAgentLogins() {
  const pool = getPool();
  if (!pool) return;
  const { rows } = await pool.query(
    `select distinct r.rolname, d.datname from pg_roles r
     left join pg_shdepend s on s.refclassid = 'pg_authid'::regclass and s.refobjid = r.oid
     left join pg_database d on d.oid = s.dbid
     where r.rolname ~ '^${LOGIN_PREFIX}[0-9a-f]{20}$' and r.rolvaliduntil < now()
       and not exists (select 1 from pg_stat_activity a where a.usename = r.rolname)`);
  for (const { rolname, datname } of rows) await dropLogin(datname ? getPoolForDatabase(datname) : pool, rolname);
}
