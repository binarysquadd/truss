// People, sessions and settings, against a pretend Ory Kratos and mail server. Needs a real Postgres (TEST_DATABASE_URL).
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import express from "express";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const people = new Map(); // identity id -> identity
const tokens = new Map(); // session token -> identity id
const kratosCalls = [];
const mails = [];
let kratos, smtp, server, db, down, authAdmin, settings, email, realtime, keys;

const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;
const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(check(), "it did not happen in time"); };

function person(address, extra = {}) {
  const id = crypto.randomUUID();
  people.set(id, {
    id, schema_id: "default", state: "active", traits: { email: address }, metadata_public: null, metadata_admin: null,
    verifiable_addresses: [{ value: address, via: "email", verified: false }], created_at: "2026-01-01", updated_at: "2026-01-01",
    credentials: { password: { identifiers: [address], config: { hashed_password: "secret-hash" } } }, ...extra,
  });
  return id;
}

/** Signs a person in and returns a small client. */
function signIn(id) {
  const token = crypto.randomUUID();
  tokens.set(token, id);
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(at(server) + path, { method, headers: { "content-type": "application/json", cookie: `truss_session=${token}`, ...headers }, body: body && JSON.stringify(body) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  };
  return { token, call, get: (p) => call("GET", p), post: (p, b = {}) => call("POST", p, b), put: (p, b) => call("PUT", p, b), patch: (p, b) => call("PATCH", p, b), del: (p) => call("DELETE", p) };
}

function fakeKratos() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { kratosCalls.push({ method: req.method, path: req.path, body: req.body }); return down ? res.status(503).json({ error: { reason: "down" } }) : next(); });
  app.get("/sessions/whoami", (req, res) => {
    const identity = people.get(tokens.get(req.headers["x-session-token"]));
    return identity?.state === "active" ? res.json({ id: "s", identity, issued_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-02T00:00:00Z" }) : res.status(401).json({});
  });
  app.get("/admin/identities", (req, res) => {
    const wanted = req.query.preview_credentials_identifier_similar;
    const all = [...people.values()].filter((i) => !wanted || i.traits.email.includes(wanted));
    const [start, size] = [Number(req.query.page_token || 0), Number(req.query.page_size)];
    // Kratos sends an address without a host.
    if (start + size < all.length) res.set("Link", `</admin/identities?page_size=${size}&page_token=${start + size}>; rel="next"`);
    return res.json(all.slice(start, start + size));
  });
  app.post("/admin/identities", (req, res) => {
    if ([...people.values()].some((i) => i.traits.email === req.body.traits.email)) return res.status(409).json({ error: { reason: "exists" } });
    return res.status(201).json(people.get(person(req.body.traits.email, { schema_id: req.body.schema_id })));
  });
  app.use("/admin/identities/:id", (req, res, next) => (people.has(req.params.id) ? next() : res.status(404).json({ error: { reason: "missing" } })));
  app.get("/admin/identities/:id", (req, res) => res.json(people.get(req.params.id)));
  app.put("/admin/identities/:id", (req, res) => { Object.assign(people.get(req.params.id), { ...req.body, credentials: { password: { identifiers: ["x"], config: {} } } }); res.json(people.get(req.params.id)); });
  app.patch("/admin/identities/:id", (req, res) => { for (const { path, value } of req.body) people.get(req.params.id)[path.slice(1)] = value; res.json(people.get(req.params.id)); });
  app.delete("/admin/identities/:id", (req, res) => { people.delete(req.params.id); res.status(204).end(); });
  const sessionsOf = (id) => [...tokens].filter(([, who]) => who === id).map(([token]) => ({ id: token, active: true, token, devices: [{ ip_address: "1.2.3.4", user_agent: "test", location: "x" }], identity: people.get(id) }));
  app.get("/admin/identities/:id/sessions", (req, res) => res.json(sessionsOf(req.params.id)));
  app.delete("/admin/identities/:id/sessions", (req, res) => { for (const s of sessionsOf(req.params.id)) tokens.delete(s.id); res.status(204).end(); });
  app.get("/admin/sessions", (_req, res) => res.json([...people.keys()].flatMap(sessionsOf)));
  app.use("/admin/sessions/:id", (req, res, next) => (tokens.has(req.params.id) ? next() : res.status(404).json({ error: { reason: "missing" } })));
  app.get("/admin/sessions/:id", (req, res) => res.json(sessionsOf(tokens.get(req.params.id)).find((s) => s.id === req.params.id)));
  app.patch("/admin/sessions/:id/extend", (req, res) => res.json({ id: req.params.id, expires_at: "2027-01-01T00:00:00Z" }));
  app.delete("/admin/sessions/:id", (req, res) => { tokens.delete(req.params.id); res.status(204).type("json").end(); });
  app.post("/admin/recovery/code", (_req, res) => res.status(201).json({ recovery_link: "http://kratos/recovery?flow=flow-r", recovery_code: "123456" }));
  app.get("/self-service/:kind/api", (req, res) => res.json({ id: `flow-${req.params.kind}`, ui: { nodes: [
    { group: "password", attributes: { name: "password" } },
    ...(req.params.kind === "login" ? [{ group: "oidc", attributes: { name: "provider", value: "google" } }] : [{ group: "totp", attributes: { name: "totp_code" } }]),
  ] } }));
  app.post("/self-service/verification", (req, res) => (req.body.email || req.body.code === "654321"
    ? res.json({ id: "flow-v", state: req.body.email ? "sent_email" : "passed_challenge" }) : res.json({ state: "sent_email", ui: { messages: [{ type: "error", text: "The code is wrong" }] } })));
  // Recovery flows an administrator makes only work with the cookies Kratos sets.
  app.post("/self-service/recovery", (req, res) => (req.body.code === "123456"
    ? res.append("Set-Cookie", "ory_kratos_session=abc; Path=/; HttpOnly").append("Set-Cookie", "csrf=xyz; Path=/").json({ state: "passed_challenge", continue_with: [{ action: "show_settings_ui", flow: { id: "set-1" } }] })
    : res.json({ ui: { messages: [{ type: "error", text: "The recovery code is invalid" }] } })));
  const withCookies = (req, res, next) => (/ory_kratos_session=abc/.test(req.headers.cookie) && /csrf=xyz/.test(req.headers.cookie) ? next() : res.status(403).json({ error: { id: "session_aal2_required" } }));
  app.get("/self-service/settings/flows", withCookies, (_req, res) => res.json({ ui: { nodes: [{ attributes: { name: "csrf_token", value: "tok" } }] } }));
  app.post("/self-service/settings", withCookies, (req, res) => (req.body.csrf_token === "tok" && !req.body.password.includes("breached")
    ? res.json({ state: "success", identity: [...people.values()][0] }) : res.status(400).json({ ui: { nodes: [{ messages: [{ type: "error", text: "The password was found in a data breach" }] }] } })));
  app.post("/self-service/login", (req, res) => (req.body.password === "right" ? res.json({ session_token: "t", session: { identity: people.get(ada) } }) : res.status(400).json({ ui: { messages: [{ type: "error", text: "wrong" }] } })));
  app.get("/schemas", (_req, res) => res.json([{ id: "default", schema: { title: "Person" } }]));
  return app;
}

function fakeMailServer() {
  return new Promise((ready) => {
    const s = net.createServer((socket) => {
      s.once("close", () => socket.destroy());
      let [data, buffer, mail] = [false, "", { body: "" }];
      socket.on("error", () => {});
      socket.write("220 test\r\n");
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let i; (i = buffer.indexOf("\r\n")) >= 0;) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (data) {
            if (line === ".") { data = false; mails.push({ ...mail, body: mail.body.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16))) }); mail = { body: "" }; socket.write("250 ok\r\n"); } else mail.body += `${line}\n`;
          } else if (/^RCPT/i.test(line)) {
            mail.to = line.match(/<(.*)>/)[1];
            socket.write(mail.to.startsWith("later") ? "451 later\r\n" : mail.to.startsWith("never") ? "550 no\r\n" : "250 ok\r\n");
          } else if (/^DATA/i.test(line)) { data = true; socket.write("354 go\r\n"); } else socket.write("250 ok\r\n");
        }
      });
    }).listen(0, "127.0.0.1", () => ready(s));
  });
}

let ada, max, admin, member;

before(async () => {
  if (!URL_) return;
  kratos = await listen(fakeKratos());
  smtp = await fakeMailServer();
  Object.assign(process.env, {
    KRATOS_PUBLIC_URL: at(kratos), KRATOS_ADMIN_URL: at(kratos), TRUSS_AUTH_REQUIRED: "true", TRUSS_PUBLIC_URL: "http://console.test", KRATOS_COURIER_SECRET: "courier-secret",
    SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.address().port), SMTP_STARTTLS: "false", SMTP_FROM: "truss@example.org", ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  });
  const state = await import("../../src/lib/state.js");
  state.setActiveDatabaseUrl(URL_);
  state.setPool(state.buildPool(URL_));
  db = state.getPool();
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  authAdmin = await import("../../src/routes/auth-admin.js");
  settings = await import("../../src/routes/settings.js");
  email = await import("../../src/lib/email.js");
  realtime = await import("../../src/lib/realtime.js");
  keys = await import("../../src/lib/api-keys.js");
  const { sessionMiddleware, resolveOrg } = await import("../../src/lib/session.js");
  const auth = await import("../../src/routes/auth.js");
  const app = express();
  app.use(express.json());
  app.post("/internal/courier", auth.courier);
  app.use(sessionMiddleware, resolveOrg, auth.router, (await import("../../src/routes/auth-webhooks.js")).router, authAdmin.router, settings.router);
  app.use((await import("../../src/routes/features.js")).router, (await import("../../src/routes/orgs.js")).router);
  server = await listen(app);
});

beforeEach(async () => {
  if (!URL_) return;
  down = false;
  for (const list of [people, tokens]) list.clear();
  ada = person("ada@accounts.test", { metadata_public: { truss_admin: true } });
  max = person("max@accounts.test");
  [admin, member] = [signIn(ada), signIn(max)];
  await admin.get("/api/settings/general");
  await member.get("/api/settings/general");
  await db.query(`delete from truss_internal.billing_config where tenant_id is null`);
  mails.length = kratosCalls.length = 0;
});

after(async () => { server?.close(); kratos?.close(); smtp?.close(); if (db) await db.end(); });

const tenantOf = async (identityId) => (await db.query(`select * from truss_internal.tenants where identity_id = $1`, [identityId])).rows[0];
const lastAudit = async (action) => (await db.query(`select * from truss_internal.audit_logs where action = $1 order by created_at desc limit 1`, [action])).rows[0];

// ─── Who may call what ───

const routesOf = (router) => router.stack.filter((l) => l.route).map(({ route }) => ({
  method: Object.keys(route.methods)[0].toUpperCase(), path: route.path.replace(/:(id|schema)/, "00000000-0000-4000-8000-000000000000"),
}));
const OWN_SETTINGS = ["GET /api/settings/general", "GET /api/settings/dashboard-config", "GET /api/settings/notifications", "POST /api/settings/notifications", "PATCH /api/settings/profile",
  "GET /api/settings/export-sizes", "POST /api/settings/export", "POST /api/settings/danger/clear-audit-logs", "POST /api/settings/danger/clear-saved-queries",
  "POST /api/settings/danger/reset-settings", "POST /api/settings/danger/delete-account"];

test("every route asks for a sign-in, and only administrators reach other people", opts, async () => {
  const routes = [...routesOf(authAdmin.router), ...routesOf(settings.router)];
  assert.ok(routes.length > 40);
  const send = (r, headers) => fetch(at(server) + r.path, { method: r.method, headers: { "content-type": "application/json", ...headers }, ...(r.method === "GET" ? {} : { body: "{}" }) });
  const { rows: [key] } = await db.query(`insert into truss_internal.api_keys (key_type, key_prefix, key_hash, tenant_id) values ('service_role', 'x', $1, $2) returning id`, [crypto.createHash("sha256").update("a-key").digest("hex"), (await tenantOf(ada)).id]);
  assert.ok(key);
  for (const r of routes) {
    const name = `${r.method} ${r.path}`;
    assert.equal((await send(r, {})).status, 401, `${name} signed out`);
    assert.equal((await send(r, { authorization: "Bearer a-key", apikey: "a-key" })).status, 401, `${name} with a key`);
    if (!OWN_SETTINGS.includes(name)) assert.equal((await send(r, { cookie: `truss_session=${member.token}` })).status, 403, `${name} for a member`);
  }
  assert.ok(!kratosCalls.some((c) => c.path.startsWith("/admin")), "nothing reached the admin API of Kratos");
});

test("demo visitors are not administrators, although other pages treat them like one", async () => {
  const { serverAdmin } = await import("../../src/lib/session.js");
  let status;
  serverAdmin({ tenant: { isAdmin: true, isDemo: true } }, { status: (s) => { status = s; return { json() {} }; } }, () => { status = "let in"; });
  assert.equal(status, 403);
});

// ─── People ───

test("the list pages, searches and never shows credentials", opts, async () => {
  const first = await admin.get("/api/auth/identities?page_size=1");
  assert.equal(first.body.identities[0].is_admin, true);
  assert.ok(first.body.next_page_token);
  const second = await admin.get(`/api/auth/identities?page_size=1&page_token=${first.body.next_page_token}`);
  assert.equal(second.body.identities[0].id, max);
  assert.equal(second.body.identities[0].is_admin, false);
  const found = await admin.get("/api/auth/identities?search=max@");
  assert.deepEqual(found.body.identities.map((i) => i.id), [max]);
  assert.deepEqual(found.body.identities[0].sign_in_methods, ["password"]);
  const detail = await admin.get(`/api/auth/identities/${max}`);
  assert.equal(detail.body.sessions.length, 1);
  assert.ok(!JSON.stringify([first.body, detail.body.identity]).includes("secret-hash"));
  assert.ok(!("token" in detail.body.sessions[0]), "session tokens stay out");
});

test("creating checks the input and says when the address is taken", opts, async () => {
  assert.equal((await admin.post("/api/auth/identities", { email: "nope", password: "long-enough" })).status, 400);
  assert.equal((await admin.post("/api/auth/identities", { email: "new@accounts.test", password: "short" })).status, 400);
  const made = await admin.post("/api/auth/identities", { email: "New@accounts.test", password: "long-enough", metadata_public: { truss_admin: true } });
  assert.equal(made.status, 201);
  assert.equal(made.body.identity.traits.email, "new@accounts.test");
  assert.equal(made.body.identity.metadata_public, null);
  assert.equal((await admin.post("/api/auth/identities", { email: "new@accounts.test", password: "long-enough" })).status, 409);
  assert.equal((await lastAudit("admin.user.create")).actor, "ada@accounts.test");
});

test("a ban ends sessions, live connections and API keys at once, and unban undoes it", opts, async () => {
  const tenant = await tenantOf(max);
  await db.query(`insert into truss_internal.api_keys (key_type, key_prefix, key_hash, tenant_id) values ('anon', 'x', $1, $2)`, [crypto.createHash("sha256").update(`key-${max}`).digest("hex"), tenant.id]);
  const works = async () => Boolean(await keys.resolveApiKey(`key-${max}`));
  assert.equal(await works(), true);
  const ws = { readyState: 1, _sessionToken: member.token, closed: null, send() {}, close(code) { this.closed = code; } };
  realtime.realtimeClients.add(ws);
  assert.equal((await admin.post(`/api/auth/identities/${max}/ban`)).status, 200);
  assert.equal(ws.closed, 1008);
  realtime.realtimeClients.clear();
  assert.equal((await member.get("/api/settings/general")).status, 401);
  assert.equal(await works(), false);
  assert.equal(people.get(max).metadata_admin.banned_by, "ada@accounts.test");
  await until(() => mails.some((m) => m.to === "max@accounts.test" && /suspended/.test(m.body)));
  assert.equal((await admin.post(`/api/auth/identities/${max}/unban`)).status, 200);
  assert.equal(people.get(max).state, "active");
  assert.deepEqual(people.get(max).metadata_admin, {});
  assert.equal(await works(), true);
});

test("an administrator cannot lock out themselves or the last administrator", opts, async () => {
  const cut = (client, id) => Promise.all([
    client.post(`/api/auth/identities/${id}/ban`), client.del(`/api/auth/identities/${id}`),
    client.patch(`/api/auth/identities/${id}/state`, { state: "inactive" }), client.put(`/api/auth/identities/${id}/administrator`, { administrator: false }),
  ]);
  assert.deepEqual((await cut(admin, ada)).map((r) => r.status), [409, 409, 409, 409]);
  assert.equal((await admin.put(`/api/auth/identities/${ada}/metadata`, { metadata_public: {} })).status, 400, "not through the metadata either");
  const batch = await admin.post("/api/auth/identities/batch-action", { ids: [ada, max], action: "delete" });
  assert.deepEqual([batch.body.success, batch.body.failed], [1, 1]);
  assert.ok(people.has(ada));
  assert.equal((await admin.post("/api/settings/danger/delete-account", { confirm_email: "ada@accounts.test" })).status, 409);
});

test("of two administrators removing each other at once, one stays", opts, async () => {
  assert.equal((await admin.put(`/api/auth/identities/${max}/administrator`, { administrator: true })).status, 200);
  const other = signIn(max);
  assert.equal((await other.get("/api/auth/identities")).status, 200);
  const [a, b] = await Promise.all([admin.post(`/api/auth/identities/${max}/ban`), other.post(`/api/auth/identities/${ada}/ban`)]);
  assert.equal([a, b].filter((r) => r.status === 200).length, 1, JSON.stringify([a.body, b.body]));
  assert.equal([ada, max].filter((id) => people.get(id).state === "active").length, 1);
});

test("removing administrator rights also clears the stored flag", opts, async () => {
  await db.query(`update truss_internal.tenants set is_admin = true where identity_id = $1`, [max]);
  assert.equal((await admin.get(`/api/auth/identities/${max}`)).body.identity.is_admin, true);
  assert.equal((await admin.put(`/api/auth/identities/${max}/administrator`, { administrator: false })).status, 200);
  assert.equal((await tenantOf(max)).is_admin, false);
  assert.equal((await signIn(max).get("/api/auth/identities")).status, 403);
});

test("metadata must be an object and cannot carry a ban", opts, async () => {
  assert.equal((await admin.put(`/api/auth/identities/${max}/metadata`, { metadata_public: "text" })).status, 400);
  assert.equal((await admin.put(`/api/auth/identities/${max}/metadata`, { metadata_admin: { banned: true } })).status, 400);
  assert.equal((await admin.put(`/api/auth/identities/${max}/metadata`, { metadata_public: { team: "a" } })).status, 200);
  assert.deepEqual(people.get(max).metadata_public, { team: "a" });
});

test("resetting a password signs the person out and tells them", opts, async () => {
  assert.equal((await admin.post(`/api/auth/identities/${max}/reset-password`, { password: "short" })).status, 400);
  assert.equal((await admin.post(`/api/auth/identities/${max}/reset-password`, { password: "a-new-password" })).status, 200);
  assert.equal((await member.get("/api/settings/general")).status, 401);
  await until(() => mails.some((m) => m.to === "max@accounts.test"));
  assert.ok(!JSON.stringify(await lastAudit("admin.user.reset_password")).includes("a-new-password"));
});

test("a recovery link goes to the console, is logged without its code, and is refused for a banned person", opts, async () => {
  const made = await admin.post(`/api/auth/identities/${max}/create-recovery-link`);
  assert.equal(made.body.recovery_link, "http://console.test/recovery?flow=flow-r");
  assert.equal(made.body.recovery_code, "123456");
  assert.ok(!JSON.stringify(await lastAudit("admin.user.recovery_link")).includes("123456"));
  assert.equal((await admin.post(`/api/auth/identities/${max}/send-recovery`)).status, 200);
  assert.ok(mails.some((m) => m.to === "max@accounts.test" && m.body.includes("123456") && m.body.includes("/recovery?flow=flow-r")));
  people.get(max).state = "inactive";
  assert.equal((await admin.post(`/api/auth/identities/${max}/create-recovery-link`)).status, 409);
});

test("the recovery page needs the right code and an accepted password, and gives no session away", opts, async () => {
  const send = (body) => fetch(`${at(server)}/api/auth/recovery/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const wrong = await send({ flow: "flow-r", code: "000000", password: "a-new-password" });
  assert.deepEqual([wrong.status, (await wrong.json()).error], [400, "The recovery code is invalid"]);
  const breached = await send({ flow: "flow-r", code: "123456", password: "breached-password" });
  assert.match((await breached.json()).error, /data breach/);
  assert.equal((await send({ flow: "flow-r", code: "123456" })).status, 400);
  const good = await send({ flow: "flow-r", code: "123456", password: "a-new-password" });
  assert.deepEqual([good.status, await good.json(), good.headers.get("set-cookie")], [200, { ok: true }, null]);
});

test("verification works from the emailed page", opts, async () => {
  const send = (code) => fetch(`${at(server)}/api/auth/verification`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ flow: "f", code }) });
  assert.equal((await send("1")).status, 400);
  assert.equal((await send("654321")).status, 200);
  assert.equal((await admin.post(`/api/auth/identities/${max}/send-verification`)).status, 200);
  people.get(max).verifiable_addresses[0].verified = true;
  assert.equal((await admin.post(`/api/auth/identities/${max}/send-verification`)).status, 409);
});

test("import takes only an address and a password, and reports each bad row", opts, async () => {
  const r = await admin.post("/api/auth/users/import", { users: [{ email: "one@accounts.test", metadata_public: { truss_admin: true } }, { email: "bad" }, { email: "max@accounts.test" }, null] });
  assert.deepEqual([r.body.imported, r.body.failed, r.body.errors.map((e) => e.row)], [1, 3, [2, 3, 4]]);
  assert.equal([...people.values()].find((i) => i.traits.email === "one@accounts.test").metadata_public, null);
  assert.equal((await admin.post("/api/auth/users/import", { users: Array(501).fill({ email: "a@b.co" }) })).status, 400);
});

test("the export has no secrets and no spreadsheet formulas", opts, async () => {
  person("=HYPERLINK(1)@x.test");
  const csv = await admin.get("/api/auth/users/export");
  assert.match(csv.body, /^id,email,state,email_verified,created_at,updated_at\n/);
  assert.match(csv.body, /,'=HYPERLINK\(1\)@x\.test,/);
  const json = await admin.get("/api/auth/users/export?format=json");
  assert.equal(json.body.length, 3);
  assert.ok(!JSON.stringify([csv.body, json.body]).includes("secret-hash"));
});

test("sessions can be listed, extended and ended", opts, async () => {
  const list = await admin.get("/api/auth/sessions");
  assert.equal(list.body.sessions.length, 2);
  assert.ok(list.body.sessions.every((s) => !("token" in s) && !JSON.stringify(s).includes("secret-hash")));
  assert.equal((await admin.patch(`/api/auth/sessions/${member.token}/extend`)).status, 200);
  assert.equal((await admin.del(`/api/auth/sessions/${member.token}`)).status, 200);
  assert.equal((await member.get("/api/settings/general")).status, 401);
  const again = signIn(max);
  assert.equal((await admin.del(`/api/auth/identities/${max}/sessions`)).status, 200);
  assert.equal((await again.get("/api/settings/general")).status, 401);
});

test("sign-ins are counted once, not on every page", opts, async () => {
  const count = async () => (await admin.get("/api/auth/login-history")).body.total;
  const before_ = await count();
  for (let i = 0; i < 3; i++) await signIn(max).get("/api/settings/general");
  assert.equal(await count(), before_);
  await db.query(`insert into truss_internal.login_history (identity_id, ip_address, user_agent, success) values ($1, '1.1.1.1', 'x', true), (null, '1.1.1.1', 'x', false)`, [max]);
  assert.equal((await admin.get("/api/auth/login-history?success=true&limit=1")).body.logins[0].email, "max@accounts.test");
  assert.ok((await admin.get("/api/auth/login-history?success=false")).body.logins.every((l) => !l.success));
  const stats = (await admin.get("/api/auth/stats")).body;
  assert.ok(stats.logins_24h >= 1 && stats.failed_logins_24h >= 1 && stats.identities >= 2);
});

test("the screens about Kratos show what it says, and an outage is told apart", opts, async () => {
  const config = (await admin.get("/api/auth/security-config")).body;
  assert.deepEqual([config.password.enabled, config.totp.enabled, config.code.enabled, config.session.lifespan, config.oidc.providers], [true, true, false, "24h", ["google"]]);
  const { providers } = (await admin.get("/api/auth/providers")).body;
  assert.deepEqual(providers.filter((p) => p.configured).map((p) => p.id), ["google"]);
  assert.deepEqual((await admin.get("/api/auth/schemas")).body.schemas, [{ id: "default", default: true }]);
  assert.equal((await admin.get("/api/auth/schemas/default")).body.schema.title, "Person");
  assert.equal((await admin.get("/api/auth/schemas/none")).status, 404);
  down = true;
  assert.equal((await admin.get("/api/auth/identities")).status, 503);
  assert.equal((await admin.get("/api/auth/security-config")).status, 503);
  assert.equal((await admin.get("/api/auth/providers")).body.kratosHealthy, false);
});

test("a sign-in and a failed one each leave one line", opts, async () => {
  const lines = async (success) => (await db.query(`select 1 from truss_internal.login_history where success = $1`, [success])).rowCount;
  const [good, bad] = [await lines(true), await lines(false)];
  for (const password of ["right", "wrong"]) await member.post("/api/auth/login", { flowId: "f", method: "password", identifier: "ada@accounts.test", password });
  let now = [];
  for (let i = 0; i < 50 && now.join() !== `${good + 1},${bad + 1}`; i++) { now = [await lines(true), await lines(false)]; await new Promise((r) => setTimeout(r, 20)); }
  assert.deepEqual(now, [good + 1, bad + 1]);
});

// ─── Emails ───

test("templates are checked, escaped and used", opts, async () => {
  const save = (body, subject = "Hello {{app_name}}") => admin.put("/api/auth/email-templates", { templates: { recovery_code: { subject, body } } });
  assert.equal((await save("no code")).status, 400);
  assert.equal((await save("{{code}} {{password}}")).status, 400);
  assert.equal((await save("{{code}}", "two\nlines")).status, 400);
  assert.equal((await admin.put("/api/auth/email-templates", { templates: { constructor: { subject: "a", body: "b" } } })).status, 400);
  assert.equal((await admin.post("/api/settings/general", { project_name: "Tea & Co", environment: "staging" })).status, 200);
  assert.equal((await save("<b>Hi</b> {{app_name}} {{code}}")).status, 200);
  await admin.post(`/api/auth/identities/${max}/send-recovery`);
  const mail = mails.at(-1).body;
  assert.match(mail, /Subject: Hello Tea & Co/);
  assert.match(mail, /From: Tea & Co <truss@example\.org>|From: "Tea & Co" <truss@example\.org>/);
  assert.match(mail, /&#60;b&#62;Hi&#60;\/b&#62; Tea &#38; Co 123456/);
  assert.equal((await admin.del("/api/auth/email-templates")).status, 200);
  assert.match((await admin.get("/api/auth/email-templates")).body.templates.recovery_code.subject, /Reset your password/);
});

test("Kratos hands over its emails with the shared token only", opts, async () => {
  const token = crypto.createHash("sha256").update("courier:courier-secret").digest("hex");
  const hand = (body, t = token) => fetch(`${at(server)}/internal/courier`, { method: "POST", headers: { "content-type": "application/json", "x-courier-token": t }, body: JSON.stringify(body) });
  const verify = { recipient: "max@accounts.test", template_type: "verification_code_valid", template_data: { verification_code: "654321", verification_url: "http://k/x?code=1&flow=flow-9" } };
  assert.equal((await hand(verify, "wrong")).status, 401);
  assert.equal(mails.length, 0);
  assert.equal((await hand(verify)).status, 200);
  assert.match(mails[0].body, /http:\/\/console\.test\/verification\?flow=flow-9&code=654321/);
  assert.equal((await hand({ ...verify, recipient: "later@x.test" })).status, 503, "Kratos should try again");
  assert.equal((await hand({ ...verify, recipient: "never@x.test" })).status, 200, "and not when that is no use");
});

test("the mail password is never sent back, private servers are refused, and the server's own settings win", opts, async () => {
  const good = { smtp_host: "smtp.example.com", smtp_port: 587, smtp_user: "me", smtp_pass: "mail-secret", smtp_from: "a@example.com" };
  assert.equal((await admin.post("/api/settings/smtp", good)).status, 409);
  const host = process.env.SMTP_HOST;
  process.env.SMTP_HOST = "";
  try {
    for (const smtp_host of ["127.0.0.1", "169.254.169.254", "localhost"]) assert.equal((await admin.post("/api/settings/smtp", { ...good, smtp_host })).status, 400, smtp_host);
    assert.equal((await admin.post("/api/settings/smtp", { ...good, smtp_host: "8.8.8.8", smtp_port: 5432 })).status, 400);
    assert.equal((await admin.post("/api/settings/smtp", { ...good, smtp_host: "8.8.8.8" })).status, 200);
    const shown = await admin.get("/api/settings/dashboard-config");
    assert.equal(shown.body.smtp.smtp_pass_set, true);
    assert.ok(!JSON.stringify(shown.body).includes("mail-secret"));
    assert.ok(!("smtp" in (await member.get("/api/settings/dashboard-config")).body));
    const { rows } = await db.query(`select value from truss_internal.billing_config where key = 'smtp_pass'`);
    assert.ok(!rows[0].value.includes("mail-secret"));
    assert.equal((await admin.post("/api/settings/smtp", { ...good, smtp_host: "8.8.4.4", smtp_pass: "" })).status, 400, "a saved password does not move to another server");
    // A name that later points inside the network is refused when connecting.
    await db.query(`update truss_internal.billing_config set value = '127.0.0.1' where key = 'smtp_host'`);
    await db.query(`update truss_internal.billing_config set value = $1 where key = 'smtp_port'`, [String(smtp.address().port)]);
    const sent = await email.sendEmail({ to: "a@b.co", subject: "x", text: "x" });
    assert.equal(sent.success, false);
    assert.match(sent.error, /private/i);
    assert.equal(mails.length, 0);
    assert.equal((await admin.post("/api/settings/smtp", { smtp_host: "", smtp_port: 587 })).status, 200);
    assert.equal((await admin.post("/api/settings/test-email")).status, 503);
  } finally { process.env.SMTP_HOST = host; }
  assert.equal((await admin.post("/api/settings/test-email", { to: "stranger@x.test" })).status, 200);
  assert.deepEqual(mails.map((m) => m.to), ["ada@accounts.test"]);
});

test("a notification follows the person's own choice", opts, async () => {
  const tenant = await tenantOf(max);
  await email.notify(tenant.id, "security", { subject: "One", lines: ["<b>x</b>"] });
  assert.equal(mails.length, 1);
  assert.ok(mails[0].body.includes("&#60;b&#62;"));
  assert.equal((await member.post("/api/settings/notifications", { prefs: { security: "no" } })).status, 400);
  assert.equal((await member.post("/api/settings/notifications", { prefs: { security: false, team: true } })).status, 200);
  await email.notify(tenant.id, "security", { subject: "Two", lines: ["x"] });
  assert.equal(mails.length, 1);
  assert.equal((await admin.get("/api/settings/notifications")).body.prefs.security, true);
});

test("auth webhooks keep their secret on the server and only fire for what they asked for", opts, async () => {
  const hook = { name: "h", url: "https://8.8.8.8/hook", secret: "hook-secret", events: ["auth.login"], enabled: true };
  assert.equal((await member.get("/api/auth/webhooks")).status, 403);
  assert.equal((await admin.put("/api/auth/webhooks", { webhooks: [{ ...hook, url: "http://127.0.0.1/x" }] })).status, 400);
  const saved = await admin.put("/api/auth/webhooks", { webhooks: [hook] });
  const [shown] = saved.body.webhooks;
  assert.deepEqual([shown.secret, shown.hasSecret], ["", true]);
  const stored = async () => JSON.parse((await db.query(`select value from truss_internal.billing_config where key like 'auth_webhooks_%'`)).rows[0].value)[0];
  const secret = (await stored()).secret;
  assert.ok(!secret.includes("hook-secret"));
  await admin.put("/api/auth/webhooks", { webhooks: [{ ...shown, name: "renamed" }] });
  assert.equal((await stored()).secret, secret, "a blank secret keeps the stored one");
  await admin.put("/api/auth/webhooks", { webhooks: [{ ...shown, url: "https://8.8.4.4/hook" }] });
  assert.equal((await stored()).secret, "", "but not for another address");
});

// ─── The person's own settings ───

test("clearing touches only the caller's rows and keeps the record of admin work", opts, async () => {
  const [a, m] = [await tenantOf(ada), await tenantOf(max)];
  for (const t of [a, m]) {
    await db.query(`insert into truss_internal.audit_logs (actor, action, resource_type, payload, tenant_id) values ('x', 'thing', 'x', '{}', $1), ('x', 'admin.user.ban', 'x', '{}', $1)`, [t.id]);
    await db.query(`insert into truss_internal.saved_queries (id, name, sql_text, tenant_id) values ($1, 'q', 'select 1', $2)`, [crypto.randomUUID(), t.id]);
  }
  assert.equal((await member.post("/api/settings/danger/clear-audit-logs")).status, 200);
  assert.equal((await member.post("/api/settings/danger/clear-saved-queries")).body.removed, 1);
  const actions = async (t) => (await db.query(`select action from truss_internal.audit_logs where tenant_id = $1 and action in ('thing', 'admin.user.ban', 'audit_logs.clear') order by 1`, [t.id])).rows.map((r) => r.action);
  assert.deepEqual(await actions(m), ["admin.user.ban", "audit_logs.clear"]);
  assert.ok((await actions(a)).includes("thing"));
  assert.equal((await db.query(`select 1 from truss_internal.saved_queries where tenant_id = $1`, [a.id])).rowCount, 1);
});

test("resetting settings keeps what is not a setting", opts, async () => {
  const m = await tenantOf(max);
  await db.query(`insert into truss_internal.billing_config (key, value, tenant_id) values ('backup_schedule', '{}', $1), ('notifications', '{}', $1)`, [m.id]);
  await db.query(`insert into truss_internal.billing_config (key, value) values ('project_name', 'x'), ('something_else', 'y')`);
  assert.equal((await member.post("/api/settings/danger/reset-settings")).status, 200);
  assert.equal((await admin.post("/api/settings/danger/reset-server-settings")).status, 200);
  const { rows } = await db.query(`select key from truss_internal.billing_config where tenant_id = $1 or key in ('project_name', 'something_else') order by 1`, [m.id]);
  assert.deepEqual(rows.map((r) => r.key).filter((k) => !["active_org", "plan"].includes(k)), ["backup_schedule", "something_else"]);
});

test("the display name is changed for the caller, at once", opts, async () => {
  assert.equal((await member.patch("/api/settings/profile", { display_name: " " })).status, 400);
  assert.equal((await member.patch("/api/settings/profile", { display_name: "Max <b>" })).status, 400);
  assert.equal((await member.patch("/api/settings/profile", { display_name: "Max M" })).status, 200);
  assert.equal((await member.get("/api/auth/session")).body.tenant.displayName, "Max M");
  assert.notEqual((await tenantOf(ada)).display_name, "Max M");
});

test("the configuration export leaves out keys, secrets and webhook paths", opts, async () => {
  const m = await tenantOf(max);
  await db.query(`insert into truss_internal.webhooks (name, table_name, url, secret, headers, tenant_id) values ('w', 'orders', 'https://hooks.test/T0/secret-path?token=1', 'wh-secret', '{"Authorization":"abc"}', $1)`, [m.id]);
  const r = await member.post("/api/settings/export", { type: "config" });
  assert.equal(r.status, 200);
  assert.equal(r.body.webhooks[0].server, "https://hooks.test");
  assert.ok(!/secret-path|wh-secret|Authorization|anon_key|service_role/.test(JSON.stringify(r.body)));
  assert.equal((await member.post("/api/settings/export", { type: "everything" })).status, 400);
  assert.equal((await member.post("/api/settings/export", { type: "database" })).status, 403, "everyone shares this database");
});

test("deleting an account needs the address, and stops while others use the organization", opts, async () => {
  const [a, m] = [await tenantOf(ada), await tenantOf(max)];
  assert.equal((await member.post("/api/settings/danger/delete-account", { confirm_email: "ada@accounts.test" })).status, 400);
  const org = async (owner, name) => {
    const { rows: [o] } = await db.query(`insert into truss_internal.organizations (name, slug, owner_tenant_id) values ($1, $2, $3) returning id`, [name, crypto.randomUUID(), owner]);
    await db.query(`insert into truss_internal.org_members (org_id, tenant_id, role) values ($1, $2, 'owner')`, [o.id, owner]);
    return o.id;
  };
  const shared = await org(m.id, "Shared team");
  await db.query(`insert into truss_internal.org_members (org_id, tenant_id, role) values ($1, $2, 'member')`, [shared, a.id]);
  const refused = await member.post("/api/settings/danger/delete-account", { confirm_email: "max@accounts.test" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Shared team/);
  assert.ok(people.has(max));
  await db.query(`delete from truss_internal.org_members where org_id = $1 and tenant_id = $2`, [shared, a.id]);

  // A project max made in someone else's organization stays there.
  const theirs = await org(a.id, "Ada's team");
  await db.query(`insert into truss_internal.org_members (org_id, tenant_id, role) values ($1, $2, 'member')`, [theirs, m.id]);
  const { rows: [kept] } = await db.query(
    `insert into truss_internal.projects (name, slug, schema_name, bucket_name, anon_key, service_role_key, api_url, status, tenant_id, org_id) values ('Kept', $1, 's', 'b', 'a', 'k', 'u', 'active', $2, $3) returning id`, [`kept-${m.id.slice(0, 8)}`, m.id, theirs]);
  assert.equal((await member.post("/api/settings/danger/delete-account", { confirm_email: "MAX@accounts.test" })).status, 200);
  assert.equal(people.has(max), false);
  const gone = (await db.query(`select status, email from truss_internal.tenants where id = $1`, [m.id])).rows[0];
  assert.deepEqual(gone, { status: "deleted", email: "" });
  assert.deepEqual((await db.query(`select tenant_id, status from truss_internal.projects where id = $1`, [kept.id])).rows[0], { tenant_id: a.id, status: "active" });
  assert.equal((await db.query(`select 1 from truss_internal.organizations where id = $1`, [shared])).rowCount, 0);
  assert.equal((await member.get("/api/settings/general")).status, 401);
});

test("when the sign-in service is down, deleting changes nothing", opts, async () => {
  const m = await tenantOf(max);
  await db.query(`insert into truss_internal.saved_queries (id, name, sql_text, tenant_id) values ($1, 'q', 'select 1', $2)`, [crypto.randomUUID(), m.id]);
  await admin.get("/api/settings/general");
  const { removePerson } = await import("../../src/lib/accounts.js");
  down = true;
  await assert.rejects(removePerson(max));
  assert.equal((await tenantOf(max)).status, "active");
  assert.equal((await db.query(`select 1 from truss_internal.saved_queries where tenant_id = $1`, [m.id])).rowCount, 1);
});

test("only an owner can make someone an owner", opts, async () => {
  const [a, m] = [await tenantOf(ada), await tenantOf(max)];
  const third = person("third@accounts.test");
  await signIn(third).get("/api/settings/general");
  const { rows: [org] } = await db.query(`insert into truss_internal.organizations (name, slug, owner_tenant_id) values ('Roles', $1, $2) returning id`, [crypto.randomUUID(), a.id]);
  await db.query(`insert into truss_internal.org_members (org_id, tenant_id, role) values ($1, $2, 'owner'), ($1, $3, 'admin')`, [org.id, a.id, m.id]);
  const { rows: [target] } = await db.query(`insert into truss_internal.org_members (org_id, tenant_id, role) values ($1, $2, 'member') returning id`, [org.id, (await tenantOf(third)).id]);
  assert.equal((await member.patch(`/api/orgs/${org.id}/members/${target.id}`, { role: "owner" })).status, 403);
  assert.equal((await member.patch(`/api/orgs/${org.id}/members/${target.id}`, { role: "viewer" })).status, 200);
  await until(() => mails.some((x) => x.to === "third@accounts.test" && /viewer/.test(x.body)));
});

test("administrators see each other's admin entries, other people do not", opts, async () => {
  await db.query(`insert into truss_internal.audit_logs (actor, action, resource_type, payload, tenant_id) values ('other', 'admin.user.ban', 'user', '{}', 'someone-else')`);
  const seen = async (c) => (await c.get("/api/auth/audit-logs?action=admin.user.ban&search=other")).body.logs.length;
  assert.ok(await seen(admin) >= 1);
  assert.equal(await seen(member), 0);
});
