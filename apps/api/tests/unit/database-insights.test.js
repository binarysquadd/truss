// The database screens' own queries. Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
let server, oathkeeper, db;

before(async () => {
  // Oathkeeper 0.40 answers /version with an HTML "not found" page.
  oathkeeper = await listen(express());
  Object.assign(process.env, { OATHKEEPER_ADMIN_URL: `http://127.0.0.1:${oathkeeper.address().port}` });
  if (URL_) process.env.DATABASE_URL = URL_;
  const app = express();
  app.use((req, _res, next) => { req.tenant = { id: "local", isAdmin: true }; next(); });
  app.use((await import("../../src/routes/oathkeeper.js")).router, (await import("../../src/routes/features.js")).router);
  server = await listen(app);
  if (!URL_) return;
  db = (await import("../../src/lib/state.js")).getPool();
  await db.query(`
    CREATE SCHEMA shop;
    CREATE TABLE shop.customers (id int PRIMARY KEY, city text);
    CREATE TABLE shop.orders (id int PRIMARY KEY, customer_id int REFERENCES shop.customers, a int, b int);
    CREATE INDEX customers_city ON shop.customers (city);
    CREATE INDEX orders_ab ON shop.orders (a, b);
    CREATE INDEX orders_ab_again ON shop.orders (a, b);
    CREATE INDEX orders_ba ON shop.orders (b, a);
    ALTER TABLE shop.orders ENABLE ROW LEVEL SECURITY;
    ALTER TABLE shop.orders FORCE ROW LEVEL SECURITY;`);
});

after(async () => { server.close(); oathkeeper.close(); if (db) { await db.query("DROP SCHEMA shop CASCADE; DELETE FROM truss_internal.audit_logs WHERE resource_id IN ('photos_2024', 'photosX2024', 'k')"); await db.end(); } });

const get = async (path) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  return { status: res.status, body: await res.json() };
};

test("the table list says where row security is on and forced", opts, async () => {
  const { status, body } = await get("/api/rls/tables");
  assert.equal(status, 200, body.error);
  assert.deepEqual(body.tables.filter((t) => t.schemaname === "shop"), [
    { schemaname: "shop", tablename: "customers", rowsecurity: false, forcerowsecurity: false },
    { schemaname: "shop", tablename: "orders", rowsecurity: true, forcerowsecurity: true },
  ]);
  const matrix = await get("/api/rls/matrix/shop/orders");
  assert.equal(matrix.status, 200, matrix.body.error);
  assert.deepEqual([matrix.body.rls_enabled, matrix.body.force_rls], [true, true]);
  const owner = matrix.body.matrix.find((r) => r.is_superuser);
  assert.deepEqual(owner.access.SELECT, { allowed: true, reason: "superuser" }, "forcing it does not bind a superuser");
});

test("the index advisor finds unused, missing and duplicate indexes", opts, async () => {
  const { status, body } = await get("/api/performance/index-advisor");
  assert.equal(status, 200, body.error);
  assert.deepEqual(body.unused.filter((i) => i.schema_name === "shop").map((i) => i.index_name).sort(), ["customers_city", "orders_ab", "orders_ab_again", "orders_ba"]);
  assert.ok(body.unused.every((i) => Number(i.index_size_bytes) > 0));
  assert.deepEqual(body.missingFkIndexes.filter((i) => i.schema_name === "shop").map((i) => i.column_name), ["customer_id"]);
  assert.deepEqual(body.duplicates.filter((d) => d.schema_name === "shop").map((d) => [d.index_a, d.index_b]), [["orders_ab", "orders_ab_again"]]);
});

test("audit logs can be searched by who and what", opts, async () => {
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  await db.query(`INSERT INTO truss_internal.audit_logs (action, actor, resource_type, resource_id, tenant_id) VALUES
    ('a', 'ann@acme.test', 'bucket', 'photos_2024', 'local'), ('b', 'bob@acme.test', 'webhook', 'photosX2024', 'local'), ('c', 'ann@acme.test', 'key', 'k', 'someone-else')`);
  const find = async (q) => (await get(`/api/auth/audit-logs?search=${encodeURIComponent(q)}`)).body.logs.map((l) => l.action).sort();
  assert.deepEqual([await find("ANN@"), await find("photos_2024"), await find("webhook"), await find("%")], [["a"], ["a"], ["b"], []]);
});

test("a gateway that does not report its version is not an error", async () => {
  assert.deepEqual(await get("/api/oathkeeper/version"), { status: 200, body: { version: null } });
});
