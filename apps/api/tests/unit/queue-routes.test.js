// Queues over HTTP: keys, roles, answers, and the routes that cover the whole server. Needs a real Postgres (TEST_DATABASE_URL).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const database = `queue_routes_${Date.now()}`;
const [BOSS, USER] = [`boss-${Date.now()}`, `user-${Date.now()}`]; // each gets a database of its own
const keys = {};
let admin, pool, server, kratos, engine, session, resolveApiKey;

const call = async (method, path, body, key, signal) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, signal, headers: { "content-type": "application/json", ...(key ? { apikey: keys[key] ?? key } : {}) }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const newKey = async (name, owner, keyType, extra = {}) => {
  const { generateApiKey } = await import("../../src/lib/api-keys.js");
  const { fullKey, prefix, hash } = generateApiKey(keyType);
  await pool.query(`insert into truss_internal.api_keys (key_type, key_prefix, key_hash, tenant_id, queue_access) values ($1, $2, $3, $4, $5)`, [keyType, prefix, hash, owner, extra.access ? JSON.stringify(extra.access) : null]);
  keys[name] = fullKey;
};

before(async () => {
  if (!URL_) return;
  kratos = http.createServer((_q, r) => r.writeHead(404, { "content-type": "application/json" }).end("{}"));
  await new Promise((r) => kratos.listen(0, "127.0.0.1", r));
  process.env.KRATOS_ADMIN_URL = `http://127.0.0.1:${kratos.address().port}`;
  process.env.ENCRYPTION_KEY ||= "0123456789abcdef0123456789abcdef";
  admin = new pg.Client(URL_);
  await admin.connect();
  await admin.query(`create database ${database}`);
  const url = new URL(URL_);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  pool = (await import("../../src/lib/state.js")).getPool();
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  await pool.query(`insert into truss_internal.tenants (id, identity_id, email, is_admin) values ($1, gen_random_uuid()::text, 'boss@x.test', true), ($2, gen_random_uuid()::text, 'user@x.test', false)`, [BOSS, USER]);
  await newKey("service", BOSS, "service_role");
  await newKey("anon", BOSS, "anon");
  await newKey("other", USER, "service_role");
  await newKey("sender", BOSS, "queue", { access: { queues: ["orders"], permissions: ["send"] } });
  await newKey("worker", BOSS, "queue", { access: { queues: ["orders"], permissions: ["consume"] } });
  await newKey("manager", BOSS, "queue", { access: { queues: null, permissions: ["manage"] } });
  ({ resolveApiKey } = await import("../../src/lib/api-keys.js"));
  engine = await import("../../src/lib/queue-engine.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.path.startsWith("/api/") && session) Object.assign(req, session); next(); });
  for (const file of ["queues", "client-api", "cache", "hydra", "projects"]) app.use((await import(`../../src/routes/${file}.js`)).router);
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
});

after(async () => {
  if (!URL_) return;
  const { rows: made } = await pool.query(`select db_name from truss_internal.tenant_databases`);
  await engine.stopEngines();
  server.closeAllConnections();
  server.close();
  kratos.close();
  await (await import("../../src/lib/state.js")).closeAllPools?.();
  await pool.end();
  for (const { db_name: name } of made) await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.query(`drop database ${database} with (force)`);
  await admin.end();
});

test("a worker's whole day over HTTP", opts, async () => {
  assert.deepEqual((await call("GET", "/v1/queues", null, "service")).body, { queues: [], on_hold: false });
  const made = await call("POST", "/v1/queues", { name: "orders", max_attempts: 3 }, "service");
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.queue.settings.max_attempts, 3);
  assert.equal((await call("POST", "/v1/queues", { name: "orders" }, "service")).status, 409);
  const sent = await call("POST", "/v1/queues/orders/messages", { messages: [{ body: { n: 1 } }, { body: { n: 2 } }] }, "sender");
  assert.deepEqual([sent.status, sent.body.messages.length], [202, 2]);
  const { body: { messages } } = await call("POST", "/v1/queues/orders/pull", { max_messages: 10 }, "worker");
  assert.deepEqual(messages.map((m) => m.body.n), [1, 2]);
  const ack = await call("POST", "/v1/queues/orders/ack", { acks: [{ lease_id: messages[0].lease_id }], rejects: [{ lease_id: messages[1].lease_id, error: "no" }] }, "worker");
  assert.deepEqual(ack.body.results.map((r) => r.status), ["ok", "ok"]);
  assert.equal((await call("GET", `/v1/queues/orders/messages/${messages[1].id}`, null, "service")).body.message.state, "dead");
  const wrong = await call("POST", "/v1/queues/orders/messages", { messages: [] }, "sender");
  assert.deepEqual([wrong.status, wrong.body.code], [400, "invalid_request"]);
  assert.equal((await call("GET", "/v1/queues/nothing", null, "service")).body.code, "queue_not_found");
});

test("a queue key opens only its queues, for what it was given", opts, async () => {
  await call("POST", "/v1/queues", { name: "private" }, "service");
  const status = async (...args) => (await call(...args)).status;
  assert.equal(await status("POST", "/v1/queues/orders/pull", {}, "sender"), 403);
  assert.equal(await status("POST", "/v1/queues/orders/messages", { messages: [{ body: 1 }] }, "worker"), 403);
  assert.equal(await status("POST", "/v1/queues/private/messages", { messages: [{ body: 1 }] }, "sender"), 403);
  assert.equal(await status("GET", "/v1/queues/private", null, "worker"), 403);
  assert.equal(await status("DELETE", "/v1/queues/orders", null, "sender"), 403);
  assert.deepEqual((await call("GET", "/v1/queues", null, "sender")).body.queues.map((q) => q.name), ["orders"]);
  assert.equal(await status("POST", "/v1/queues", { name: "by-manager" }, "manager"), 201);
  assert.equal(await status("POST", "/v1/queues/by-manager/pull", {}, "manager"), 403);
  assert.equal(await status("DELETE", "/v1/queues/by-manager", null, "manager"), 200);
  for (const key of ["anon", "truss_qk_wrong"]) assert.equal(await status("GET", "/v1/queues", null, key), 403);
  assert.equal(await status("GET", "/v1/queues"), 401);
});

test("a queue key opens nothing else, not even what a public key may", opts, async () => {
  for (const [method, path, body] of [["GET", "/v1/db/anything"], ["POST", "/v1/sql", { sql: "select 1" }], ["GET", "/v1/keys"], ["GET", "/v1/oauth2/discovery"]]) {
    const r = await call(method, path, body, "manager");
    assert.deepEqual([r.status, r.body.error], [403, "A queue key works only with /v1/queues."], path);
  }
  assert.equal(await resolveApiKey(keys.manager), null);
  assert.ok(await resolveApiKey(keys.manager, { queueKeys: true }));
});

test("queue keys are made, listed and rotated with their limits", opts, async () => {
  const make = (body) => call("POST", "/v1/keys", { key_type: "queue", ...body }, "service");
  assert.equal((await make({})).status, 400);
  assert.equal((await make({ permissions: ["all"] })).status, 400);
  assert.equal((await make({ permissions: ["send"], queues: [] })).status, 400);
  const made = (await make({ permissions: ["send"], queues: ["orders"] })).body;
  assert.match(made.secret, /^truss_qk_/);
  const { body } = await call("POST", `/v1/keys/${made.key.id}/rotate`, {}, "service");
  assert.deepEqual(body.new_key.queue_access, { queues: ["orders"], permissions: ["send"] });
  assert.equal((await call("POST", "/v1/queues/orders/pull", {}, body.secret)).status, 403);
  assert.equal((await call("POST", "/v1/queues/orders/messages", { messages: [{ body: 1 }] }, body.secret)).status, 202);
});

test("a message goes back at once when the worker hangs up", opts, async () => {
  await call("POST", "/v1/queues", { name: "hangup" }, "service");
  const gone = new AbortController();
  const waiting = call("POST", "/v1/queues/hangup/pull", { wait_seconds: 20 }, "service", gone.signal).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  gone.abort();
  await waiting;
  await call("POST", "/v1/queues/hangup/messages", { messages: [{ body: 1 }] }, "service");
  const { body: { messages } } = await call("POST", "/v1/queues/hangup/pull", { wait_seconds: 2 }, "service");
  assert.deepEqual(messages.map((m) => m.attempt), [1]);
});

test("the console: viewers look, members change, nobody without a session", opts, async () => {
  assert.equal((await call("GET", "/api/queues")).status, 401);
  session = { tenant: { id: USER }, org: { role: "viewer" } };
  assert.equal((await call("GET", "/api/queues")).status, 200);
  assert.equal((await call("POST", "/api/queues", { name: "viewer" })).status, 403);
  session.org.role = "member";
  assert.equal((await call("POST", "/api/queues", { name: "member" })).status, 201);
  const entry = await pool.query(`select tenant_id, resource_id from truss_internal.audit_logs where action = 'queue.create' and resource_id = 'member'`);
  assert.equal(entry.rows[0].tenant_id, USER);
});

test("routes that cover the whole server need an administrator", opts, async () => {
  for (const [method, path] of [["GET", "/v1/auth/identities"], ["GET", "/v1/auth/identities/x"], ["GET", "/v1/oauth2/clients"], ["POST", "/v1/oauth2/clients"], ["DELETE", "/v1/oauth2/clients/x"], ["GET", "/v1/metrics"], ["GET", "/v1/storage/buckets"]]) {
    assert.equal((await call(method, path, method === "POST" ? {} : null, "other")).status, 403, path);
  }
  assert.equal((await call("GET", "/v1/metrics", null, "service")).status, 200);
  const cache = [["GET", "/api/cache/info"], ["GET", "/api/cache/keys"], ["GET", "/api/cache/keys/a"], ["PUT", "/api/cache/keys/a"], ["DELETE", "/api/cache/keys/a"], ["POST", "/api/cache/flush"]];
  const skip = [["POST", "/api/hydra/clients", { skip_consent: true }], ["POST", "/api/hydra/clients", { metadata: { skip_consent: true } }]];
  for (const tenant of [{ id: USER }, { id: "demo", isAdmin: true, isDemo: true }]) {
    session = { tenant };
    for (const [method, path, body] of [...cache, ...skip, ["GET", "/api/admin/stats"]]) assert.equal((await call(method, path, body)).status, 403, `${path} ${tenant.id}`);
  }
  session = { tenant: { id: BOSS, isAdmin: true } };
  assert.notEqual((await call("GET", "/api/cache/info")).status, 403);
});

test("a message with an idempotency key can be opened, sent again and deleted by its id", opts, async () => {
  await call("POST", "/v1/queues", { name: "by-id", max_attempts: 1 }, "service");
  for (const key of ["a", "b", "c", "d", "e", "f"]) {
    const sent = await call("POST", "/v1/queues/by-id/messages", { messages: [{ body: key, idempotency_key: key }] }, "service");
    const { id } = sent.body.messages[0], path = `/v1/queues/by-id/messages/${id}`;
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const state = async () => (await call("GET", path, null, "service")).body.message?.state;
    assert.equal(await state(), "waiting");
    const { body: { messages: [m] } } = await call("POST", "/v1/queues/by-id/pull", {}, "service");
    await call("POST", "/v1/queues/by-id/ack", { rejects: [{ lease_id: m.lease_id }] }, "service");
    assert.equal(await state(), "dead");
    assert.equal((await call("POST", "/v1/queues/by-id/redrive", { ids: [id] }, "service")).body.resent, 1);
    assert.equal((await call("DELETE", path, null, "service")).status, 200);
  }
});
