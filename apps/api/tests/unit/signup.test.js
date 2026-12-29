// The invitation tests need a real Postgres (TEST_DATABASE_URL) and are skipped otherwise.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const calls = []; // what reached Kratos
let kratos, server, db, signup;

const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;

before(async () => {
  const fake = express();
  fake.use(express.json(), (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    if (req.path === "/admin/identities") return res.status(201).json({ id: "new-id" });
    if (req.path.endsWith("/api")) return res.json({ id: "flow-1" });
    return res.json({ session_token: "secret-token", session: { identity: { traits: { email: "x@acme.test" } } } });
  });
  kratos = await listen(fake);
  Object.assign(process.env, { KRATOS_PUBLIC_URL: at(kratos), KRATOS_ADMIN_URL: at(kratos), TRUSS_AUTH_REQUIRED: "true" });
  if (URL_) {
    const state = await import("../../src/lib/state.js");
    state.setActiveDatabaseUrl(URL_);
    state.setPool(state.buildPool(URL_));
    db = state.getPool();
    await (await import("../../src/lib/internal.js")).ensureInternalSchema();
    const org = await db.query(`INSERT INTO truss_internal.organizations (name, slug, owner_tenant_id) VALUES ('Acme', 'acme', 'owner') RETURNING id`);
    for (const [token, email, expires, accepted] of [
      ["good", "new@acme.test", "now() + interval '1 day'", "null"],
      ["old", "old@acme.test", "now() - interval '1 day'", "null"],
      ["used", "used@acme.test", "now() + interval '1 day'", "now()"],
    ]) {
      await db.query(`INSERT INTO truss_internal.invitations (org_id, email, role, token, expires_at, accepted_at) VALUES ($1, $2, 'member', $3, ${expires}, ${accepted})`, [org.rows[0].id, email, token]);
    }
  }
  signup = await import("../../src/lib/signup.js");
  const app = express();
  app.use(express.json(), (await import("../../src/routes/auth.js")).router);
  // Whoever the x-test-email header names is signed in.
  app.use((req, _res, next) => { const email = req.get("x-test-email"); if (email) req.tenant = { id: email, email }; next(); });
  app.use((await import("../../src/routes/orgs.js")).router);
  server = await listen(app);
});

beforeEach(() => { calls.length = 0; delete process.env.TRUSS_ALLOW_SIGNUP; });
after(async () => {
  server?.close(); kratos.close();
  if (db) { await db.query("DELETE FROM truss_internal.organizations WHERE slug = 'acme'"); await db.end(); }
});

const register = async (body) => {
  const res = await fetch(`${at(server)}/api/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, cookie: res.headers.get("set-cookie") || "", ...(await res.json()) };
};
const person = (email, extra = {}) => ({ flowId: "flow-1", method: "password", traits: { email }, password: "a-long-password", ...extra });

test("sign-up is open unless it is turned off, and a typo turns it off", () => {
  for (const [value, open] of [[undefined, true], ["", true], ["true", true], ["TRUE", true], ["false", false], ["no", false], ["flase", false]]) {
    assert.equal(signup.signupAllowed({ TRUSS_ALLOW_SIGNUP: value }), open, String(value));
  }
});

test("open sign-up works as before", async () => {
  const r = await register(person("a@acme.test"));
  assert.equal(r.status, 200);
  assert.match(r.cookie, /secret-token/);
});

test("with sign-up off, nothing reaches Kratos", async () => {
  process.env.TRUSS_ALLOW_SIGNUP = "false";
  const get = await fetch(`${at(server)}/api/auth/register`);
  assert.equal(get.status, 403);
  assert.equal((await get.json()).code, "SIGNUP_DISABLED");
  for (const body of [person("a@acme.test"), { flowId: "flow-1", method: "oidc", provider: "google", traits: { email: "a@acme.test" } }]) {
    assert.equal((await register(body)).status, 403);
  }
  assert.deepEqual(calls, []);
});

test("the session answer tells the sign-in page whether sign-up is on", async () => {
  const ask = async () => (await fetch(`${at(server)}/api/auth/session`)).json();
  assert.equal((await ask()).signupEnabled, true);
  process.env.TRUSS_ALLOW_SIGNUP = "false";
  assert.equal((await ask()).signupEnabled, false);
});

test("an invited person can still create an account", opts, async () => {
  process.env.TRUSS_ALLOW_SIGNUP = "false";
  const r = await register(person("New@Acme.test", { invite: "good" }));
  assert.equal(r.status, 200, r.error);
  assert.equal(r.authenticated, true);
  assert.equal(r.session_token, undefined);
  assert.match(r.cookie, /secret-token/);
  const created = calls.find((c) => c.path === "/admin/identities").body;
  assert.equal(created.traits.email, "new@acme.test");
  assert.equal(created.metadata_public, undefined);
});

test("an invitation works only while valid, and only for its own address", opts, async () => {
  process.env.TRUSS_ALLOW_SIGNUP = "false";
  for (const [email, invite] of [["other@acme.test", "good"], ["old@acme.test", "old"], ["used@acme.test", "used"], ["new@acme.test", "nope"], ["new@acme.test", { a: 1 }]]) {
    assert.equal((await register(person(email, { invite }))).status, 403, `${email} ${invite}`);
  }
  assert.equal((await register(person("new@acme.test", { invite: "good", password: "short" }))).status, 400);
  assert.deepEqual(calls, []);
});

test("only the invited address can open or accept an invitation", opts, async () => {
  await db.query(`INSERT INTO truss_internal.invitations (org_id, email, role, token, expires_at) SELECT id, 'Ann@Acme.test', 'admin', 'for-ann', now() + interval '1 day' FROM truss_internal.organizations WHERE slug = 'acme'`);
  const ask = async (email, method, end = "") => {
    const res = await fetch(`${at(server)}/api/invites/for-ann${end}`, { method, headers: { "x-test-email": email } });
    return { status: res.status, body: await res.json() };
  };
  const members = async () => (await db.query(`SELECT m.tenant_id, m.role FROM truss_internal.org_members m JOIN truss_internal.organizations o ON o.id = m.org_id WHERE o.slug = 'acme'`)).rows;
  for (const other of ["bob@acme.test", "ann@acme.test.evil.test"]) {
    for (const [method, end] of [["GET"], ["POST", "/accept"]]) {
      const { status, body } = await ask(other, method, end);
      assert.equal(status, 403, `${method} as ${other}`);
      assert.match(body.error, /another email address/);
      assert.doesNotMatch(JSON.stringify(body), /ann@/i, "does not say whose it is");
    }
  }
  assert.deepEqual(await members(), []);
  assert.equal((await ask("ann@acme.test", "GET")).body.org_name, "Acme");
  assert.equal((await ask("ann@acme.test", "POST", "/accept")).status, 200);
  assert.deepEqual(await members(), [{ tenant_id: "ann@acme.test", role: "admin" }]);
});
