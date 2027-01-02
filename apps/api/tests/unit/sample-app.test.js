// Loading the sample app on a self-hosted server. Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
let server, db, tenant;

before(async () => {
  if (!URL_) return;
  // Storage and sign-in are optional for it, so they are left out.
  Object.assign(process.env, { DATABASE_URL: URL_, KRATOS_ADMIN_URL: "http://127.0.0.1:1", KRATOS_PUBLIC_URL: "http://127.0.0.1:1" });
  const app = express();
  app.use((req, _res, next) => { req.tenant = tenant; next(); });
  app.use((await import("../../src/routes/sample-app.js")).router);
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  db = (await import("../../src/lib/state.js")).getPool();
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
});
after(async () => {
  if (!URL_) return;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
});

const ask = async (method, action) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/sample-app/${action}`, { method });
  return { status: res.status, body: await res.json() };
};

test("someone who is not an administrator is told who can load it", opts, async () => {
  tenant = { id: "member", isAdmin: false };
  for (const [method, action] of [["GET", "status"], ["POST", "load"], ["DELETE", "unload"]]) {
    const { status, body } = await ask(method, action);
    assert.equal(status, 403);
    assert.match(body.error, /administrator/);
  }
});

test("an administrator can load it, also when an earlier copy left its saved queries behind", opts, async () => {
  tenant = { id: "admin", isAdmin: true };
  await db.query(`INSERT INTO truss_internal.saved_queries (id, name, sql_text, schema_name, tenant_id) VALUES ('sample-popular-posts', 'Popular Posts', 'select 1', 'sample_app', 'someone-else')`);
  const load = await ask("POST", "load");
  assert.equal(load.status, 201, load.body.error);
  const { rows } = await db.query(`SELECT DISTINCT tenant_id FROM truss_internal.saved_queries WHERE id LIKE 'sample-%'`);
  assert.deepEqual(rows, [{ tenant_id: "admin" }]);
  assert.equal((await ask("GET", "status")).body.loaded, true);
  assert.equal((await ask("DELETE", "unload")).status, 200);
});
