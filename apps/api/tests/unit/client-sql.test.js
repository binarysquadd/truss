// Runs against a real Postgres when TEST_DATABASE_URL points at a throwaway one, and is skipped otherwise.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
let state, server, db, secret;

async function sql(text, extra = {}) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/sql`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: secret },
    body: JSON.stringify({ sql: text, ...extra }),
  });
  return { status: res.status, ...(await res.json()) };
}
const ok = async (text, extra) => {
  const r = await sql(text, extra);
  assert.equal(r.status, 200, `${text}: ${r.error}`);
  return r;
};

before(async () => {
  if (!URL_) return;
  state = await import("../../src/lib/state.js");
  state.setActiveDatabaseUrl(URL_);
  state.setPool(state.buildPool(URL_));
  db = state.getPool();
  const { ensureInternalSchema } = await import("../../src/lib/internal.js");
  await ensureInternalSchema();
  const { generateApiKey } = await import("../../src/lib/api-keys.js");
  const key = generateApiKey("service_role");
  secret = key.fullKey;
  await db.query(`INSERT INTO truss_internal.api_keys (key_type, key_prefix, key_hash, label) VALUES ('service_role', $1, $2, 'test')`, [key.prefix, key.hash]);
  const { router } = await import("../../src/routes/client-api.js");
  const app = express();
  app.use(express.json(), router);
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
}, opts);

beforeEach(async () => {
  if (URL_) await db.query(`DROP TABLE IF EXISTS made, t; CREATE TABLE t (id int PRIMARY KEY, "limit" text); INSERT INTO t SELECT g, 'x' FROM generate_series(1, 10) g`);
}, opts);

after(async () => {
  if (!URL_) return;
  server.close();
  await db.end();
});

test("writes and schema changes work, with and without parameters", opts, async () => {
  assert.equal((await ok("INSERT INTO t VALUES (11, 'a')")).rowCount, 1);
  assert.equal((await ok("INSERT INTO t (id) VALUES ($1);", { params: [12] })).command, "INSERT");
  assert.equal((await ok("UPDATE t SET \"limit\" = 'y' WHERE id < 3")).rowCount, 2);
  assert.equal((await ok("DELETE FROM t WHERE id = 1 -- just one")).rowCount, 1);
  await ok("CREATE TABLE made (id int)");
  await ok("/* now */ ALTER TABLE made ADD COLUMN note text;");
  await ok("DROP TABLE made");
});

test("a write is complete even when more rows are returned than the cap", opts, async () => {
  const r = await ok("UPDATE t SET \"limit\" = 'z' RETURNING id", { row_limit: 3 });
  assert.equal(r.rows.length, 3);
  assert.equal(r.rowLimitApplied, true);
  const cte = await ok("WITH d AS (DELETE FROM t WHERE id > 5 RETURNING id) SELECT * FROM d", { row_limit: 2 });
  assert.equal(cte.rows.length, 2);
  const { rows } = await db.query(`SELECT count(*)::int AS n, bool_and("limit" = 'z') AS all_done FROM t`);
  assert.deepEqual(rows[0], { n: 5, all_done: true });
});

test("reads are capped whatever they look like", opts, async () => {
  for (const read of [
    "SELECT id FROM t",
    "SELECT id FROM t; ",
    "SELECT id FROM t -- newest first",
    "SELECT \"limit\" FROM t",
    "SELECT id, 'no limit here' AS s FROM t",
    "SELECT id FROM t LIMIT 9",
    "WITH a AS (SELECT * FROM t LIMIT 8) SELECT * FROM a",
    "VALUES (1), (2), (3), (4)",
    "TABLE t",
  ]) {
    const r = await ok(read, { row_limit: 3 });
    assert.equal(r.rows.length, 3, read);
    assert.equal(r.rowCount, 3, read);
    assert.equal(r.rowLimitApplied, true, read);
  }
});

test("the cap is reported only when it removed rows", opts, async () => {
  for (const [read, extra] of [["SELECT id FROM t", { row_limit: 10 }], ["SELECT id FROM t LIMIT 2", {}], ["SHOW work_mem", {}], ["EXPLAIN SELECT 1", {}]]) {
    const r = await ok(read, extra);
    assert.equal(r.rowLimitApplied, false, read);
    assert.ok(r.rows.length > 0 && r.command, read);
  }
  assert.equal((await ok("SELECT id FROM t WHERE id = $1", { params: [4] })).columns[0].typeName, "int4");
});

test("statements that would leak into the next request are refused", opts, async () => {
  for (const text of ["BEGIN", "/* x */ COMMIT", "SET ROLE anon", "RESET ALL", "DISCARD ALL", "LISTEN x", "SELECT 1; DROP TABLE t"]) {
    assert.equal((await sql(text)).status, 400, text);
  }
  assert.match((await sql("SELECT 1; SELECT 2")).error, /one statement/i);
  assert.equal((await ok("SELECT count(*)::int AS n FROM t")).rows[0].n, 10);
});

test("the blocklist still applies, and errors do not break the connection", opts, async () => {
  assert.equal((await sql("CREATE/**/EXTENSION dblink")).status, 403);
  assert.equal((await sql("COPY t TO STDOUT")).status, 403);
  assert.equal((await sql("SELECT * FROM missing")).code, "42P01");
  assert.equal((await sql("SELECT 1/(5-id) FROM t")).code, "22012");
  // A constraint checked at commit fails after the statement itself succeeded.
  await ok("CREATE TABLE made (id int REFERENCES t DEFERRABLE INITIALLY DEFERRED)");
  assert.equal((await sql("INSERT INTO made VALUES (999)")).code, "23503");
  assert.equal((await sql("SELECT pg_sleep(2)", { timeout: 200 })).status, 400);
  assert.equal((await sql("SELECT $1::int", { params: [{ a: 1 }] })).status, 400);
  assert.equal((await ok("-- nothing here")).rows.length, 0);
  for (let i = 0; i < 25; i++) assert.equal((await ok("SELECT 1 AS n")).rows[0].n, 1);
});
