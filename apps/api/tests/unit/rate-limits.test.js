import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { clientIp, createRateLimits, markKeyVerified } from "../../src/lib/rate-limits.js";

const ENV = { TRUSS_RATE_LIMIT_CONSOLE: "5", TRUSS_RATE_LIMIT_DATA: "4", TRUSS_RATE_LIMIT_ANONYMOUS: "3" };

async function serve(t, env = ENV) {
  const limits = createRateLimits(env);
  const app = express();
  app.set("trust proxy", 1);
  // Stands in for the session check: only this cookie is a real session.
  app.use((req, _res, next) => {
    const user = /^session=(good-\w+)$/.exec(req.headers.cookie || "")?.[1];
    if (user) req.tenant = { id: user };
    next();
  });
  app.use("/api/", limits.console);
  app.use("/v1/", limits.data);
  app.post("/api/auth/register", limits.credentials);
  app.post("/api/sql/query", limits.expensive);
  app.use((_req, res) => res.json({ ok: true }));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => server.close());
  return async (path, headers = {}, method = "GET") => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers });
    await res.text();
    return res.status;
  };
}
const times = async (n, call) => { const out = []; for (let i = 0; i < n; i++) out.push(await call(i)); return out; };
const blocked = (codes) => codes.filter((c) => c === 429).length;

test("the console and the data API have separate budgets", async (t) => {
  const get = await serve(t);
  markKeyVerified("truss_sk_real", "key-1");
  assert.equal(blocked(await times(6, () => get("/api/x", { cookie: "session=good-a" }))), 1);
  assert.equal(await get("/v1/db/t", { apikey: "truss_sk_real" }), 200);
});

test("two signed-in people behind one address do not share a budget", async (t) => {
  const get = await serve(t);
  assert.equal(blocked(await times(6, () => get("/api/x", { cookie: "session=good-a" }))), 1);
  assert.equal(await get("/api/x", { cookie: "session=good-b" }), 200);
});

test("made-up keys and sessions count against the address", async (t) => {
  const get = await serve(t);
  assert.equal(blocked(await times(5, (i) => get("/v1/db/t", { apikey: `truss_sk_fake_${i}` }))), 2);
  assert.equal(blocked(await times(5, (i) => get("/api/x", { cookie: `session=bad-${i}` }))), 2);
});

test("a flood of made-up keys does not block a key already in use", async (t) => {
  const get = await serve(t);
  markKeyVerified("truss_sk_real", "key-1");
  await times(6, (i) => get("/v1/db/t", { apikey: `truss_sk_fake_${i}` }));
  assert.equal(await get("/v1/db/t", { "x-api-key": "truss_sk_real" }), 200);
});

test("one abusive visitor cannot use up a public key for everyone", async (t) => {
  const get = await serve(t);
  markKeyVerified("truss_pk_public", "key-2");
  assert.equal(blocked(await times(5, () => get("/v1/db/t", { apikey: "truss_pk_public", "x-forwarded-for": "203.0.113.1" }))), 1);
  assert.equal(await get("/v1/db/t", { apikey: "truss_pk_public", "x-forwarded-for": "203.0.113.2" }), 200);
});

test("sign-up attempts are limited per address, whatever the forged address header says", async (t) => {
  const get = await serve(t, { TRUSS_RATE_LIMIT_ANONYMOUS: "1000" });
  const codes = await times(32, (i) => get("/api/auth/register", { "x-forwarded-for": `198.51.100.${i}, 203.0.113.9` }, "POST"));
  assert.equal(blocked(codes), 2);
});

test("running queries does not use up the sign-up budget", async (t) => {
  const get = await serve(t, {});
  assert.equal(blocked(await times(31, () => get("/api/sql/query", { cookie: "session=good-a" }, "POST"))), 1);
  assert.equal(await get("/api/auth/register", {}, "POST"), 200);
});

test("a bad setting falls back to the default and 0 turns a limit off", async (t) => {
  assert.equal(blocked(await times(8, await serve(t, { TRUSS_RATE_LIMIT_ANONYMOUS: "lots" }).then((get) => () => get("/api/x")))), 0);
  assert.equal(blocked(await times(8, await serve(t, { TRUSS_RATE_LIMIT_ANONYMOUS: "0" }).then((get) => () => get("/api/x")))), 0);
  const off = await serve(t, { ...ENV, TRUSS_DISABLE_RATE_LIMIT: "true" });
  assert.equal(blocked(await times(8, () => off("/api/x"))), 0);
});

test("the client address skips only trusted proxies", () => {
  const req = { socket: { remoteAddress: "172.18.0.5" }, headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.7" } };
  assert.equal(clientIp(req, 1), "203.0.113.7");
  assert.equal(clientIp(req, 0), "172.18.0.5");
  assert.equal(clientIp({ socket: { remoteAddress: "10.0.0.1" }, headers: {} }, 1), "10.0.0.1");
});

test("the health check always answers, because Kubernetes restarts an API that does not", async (t) => {
  const get = await serve(t);
  assert.ok(blocked(await times(10, () => get("/api/x"))) > 0);
  assert.equal(await get("/api/health"), 200);
});
