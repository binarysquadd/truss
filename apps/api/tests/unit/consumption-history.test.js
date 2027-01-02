// Runs against a real Postgres when TEST_DATABASE_URL points at a throwaway one, and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const TENANT = "11111111-1111-4111-8111-111111111111";
let state, server, db;
const history = async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/consumption/history?days=7`);
  return { status: res.status, body: await res.json() };
};

before(async () => {
  if (!URL_) return;
  state = await import("../../src/lib/state.js");
  state.setActiveDatabaseUrl(URL_);
  state.setPool(state.buildPool(URL_));
  db = state.getPool();
  const { router } = await import("../../src/routes/branches.js");
  const app = express();
  app.use((req, _res, next) => { req.tenant = { id: TENANT }; next(); }, router);
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
}, opts);

after(async () => {
  if (!URL_) return;
  server.close();
  await db.query("DROP TABLE IF EXISTS truss_internal.usage_snapshots");
  await db.end();
});

test("an install without usage snapshots has an empty history", opts, async () => {
  assert.deepEqual(await history(), { status: 200, body: { snapshots: [], days: 7 } });
});

test("snapshots are returned where the table exists, and other errors still show", opts, async () => {
  await db.query(`CREATE TABLE truss_internal.usage_snapshots (id serial, captured_at timestamptz DEFAULT now(), tenant_id text)`);
  await db.query(`INSERT INTO truss_internal.usage_snapshots (tenant_id) VALUES ($1), ('someone-else')`, [TENANT]);
  assert.equal((await history()).body.snapshots.length, 1);
  await db.query(`ALTER TABLE truss_internal.usage_snapshots DROP COLUMN captured_at`);
  assert.equal((await history()).status, 500);
});
