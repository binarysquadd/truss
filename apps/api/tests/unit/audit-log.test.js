// OAuth client, permission and realtime changes have to show up in the organization's audit log.
// Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const ORG = crypto.randomUUID();
const TABLE = `audit_${crypto.randomBytes(3).toString("hex")}`;
let db, ory, app, rt;

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));

before(async () => {
  if (!URL_) return;
  // Stands in for Hydra and Keto: every client belongs to ORG and every change is accepted.
  ory = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ client_id: "c1", metadata: { tenant_id: ORG }, namespace: "docs" }));
  });
  const oryUrl = await listen(ory);
  Object.assign(process.env, { DATABASE_URL: URL_, HYDRA_ADMIN_URL: oryUrl, KETO_READ_URL: oryUrl, KETO_WRITE_URL: oryUrl });
  db = (await import("../../src/lib/state.js")).getPool();
  rt = await import("../../src/lib/realtime.js");
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  await db.query(`CREATE TABLE ${TABLE} (id int primary key)`);
  const api = express();
  api.use(express.json(), (req, _res, next) => { req.tenant = { id: ORG, isAdmin: true }; next(); });
  for (const name of ["hydra", "keto", "realtime"]) api.use((await import(`../../src/routes/${name}.js`)).router);
  app = http.createServer(api);
  app.url = await listen(app);
}, opts);

after(async () => {
  if (!URL_) return;
  app.close(); ory.close();
  await rt.closeRealtimeListeners();
  await db.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
  await db.query(`DELETE FROM truss_internal.realtime_subscriptions WHERE tenant_id = $1`, [ORG]);
  await db.query(`DELETE FROM truss_internal.audit_logs WHERE tenant_id = $1`, [ORG]);
  await db.end();
});

const tuple = { namespace: "docs", object: "readme", relation: "view", subject_id: "ann" };
const cases = [
  ["hydra.client.create", "POST", "/api/hydra/clients", { client_name: "shop" }],
  ["hydra.client.update", "PUT", "/api/hydra/clients/c1", { client_name: "shop" }],
  ["hydra.client.secret_rotated", "POST", "/api/hydra/clients/c1/secret", {}],
  ["hydra.client.delete", "DELETE", "/api/hydra/clients/c1"],
  ["keto.tuple.create", "PUT", "/api/keto/relation-tuples", tuple],
  ["keto.tuple.delete", "DELETE", `/api/keto/relation-tuples?${new URLSearchParams(tuple)}`],
  ["realtime.subscribe", "POST", "/api/realtime/subscribe", { table: TABLE }],
  ["realtime.unsubscribe", "DELETE", `/api/realtime/subscribe?table=${TABLE}`],
];
for (const [action, method, path, body] of cases) {
  test(`${action} is in the audit log`, opts, async () => {
    const res = await fetch(app.url + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
    assert.ok(res.ok, `${res.status} ${await res.text()}`);
    const { rows } = await db.query(`SELECT resource_id FROM truss_internal.audit_logs WHERE tenant_id = $1 AND action = $2`, [ORG, action]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].resource_id);
  });
}
