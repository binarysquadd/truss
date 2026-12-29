// A new account's first page sends many requests at once, possibly to several API servers.
// Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const made = [];
let kratos, db, session;

before(async () => {
  if (!URL_) return;
  kratos = http.createServer((req, res) => {
    const id = req.headers["x-session-token"];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ identity: { id, traits: { email: `${id}@acme.test` } } }));
  });
  await new Promise((r) => kratos.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { DATABASE_URL: URL_, KRATOS_PUBLIC_URL: `http://127.0.0.1:${kratos.address().port}`, TRUSS_AUTH_REQUIRED: "true" });
  db = (await import("../../src/lib/state.js")).getPool();
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  session = await import("../../src/lib/session.js");
});

after(async () => {
  if (!URL_) return;
  const { evictPool } = await import("../../src/lib/state.js");
  for (const name of made) { evictPool(name); await db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); }
  kratos.close();
  await db.end();
});

test("every one of a new account's first requests is signed in, and one account is made", opts, async () => {
  const id = crypto.randomUUID();
  await Promise.all(Array.from({ length: 12 }, () => db.query("SELECT pg_sleep(0.2)"))); // open every connection first
  const people = await Promise.all(Array.from({ length: 12 }, () => session.verifySession({ headers: { cookie: `truss_session=${id}` } })));
  assert.equal(people.filter(Boolean).length, 12);
  assert.equal(new Set(people.map((p) => p.id)).size, 1);
  let projects = 0;
  for (let i = 0; i < 100 && !projects; i++) {
    await new Promise((r) => setTimeout(r, 100));
    projects = (await db.query(`SELECT 1 FROM truss_internal.projects WHERE tenant_id = $1`, [people[0].id])).rowCount;
  }
  made.push(...(await db.query(`SELECT db_name FROM truss_internal.tenant_databases WHERE tenant_id = $1`, [people[0].id])).rows.map((r) => r.db_name));
  assert.equal(projects, 1);
});

test("two servers can make the same account's database at the same moment", opts, async () => {
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  made.push(...ids.map((id) => `truss_t_${id.replace(/-/g, "").slice(0, 12)}`));
  const code = `
    const { ensureTenantDatabase } = await import(${JSON.stringify(new URL("../../src/lib/tenant-db.js", import.meta.url).href)});
    await new Promise((r) => setTimeout(r, ${Date.now() + 1500} - Date.now()));
    const out = [];
    for (const id of ${JSON.stringify(ids)}) out.push(await ensureTenantDatabase(id).catch((e) => "failed: " + e.message));
    console.log("RESULT" + JSON.stringify(out)); process.exit(0);`;
  const server = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { env: process.env });
  for (const { stdout } of await Promise.all([server(), server(), server()])) {
    assert.deepEqual(JSON.parse(stdout.match(/RESULT(.*)/)[1]), made.slice(-ids.length));
  }
});
