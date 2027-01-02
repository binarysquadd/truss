#!/usr/bin/env node
/**
 * Drives a running Truss install the way people use it. No dependencies. Use a throwaway install.
 *
 *   node hack/e2e/truss.mjs seed      creates accounts, tables, keys, files and more, and writes STATE
 *   node hack/e2e/truss.mjs check     proves that everything in STATE still works, then uses each feature
 *   node hack/e2e/truss.mjs sessions  proves that sign-in and sign-out work for a new account
 *   node hack/e2e/truss.mjs replicas  proves that two API servers, at BASE and BASE2, act as one
 *
 * BASE            public address of the console          http://localhost:3000
 * ADMIN_PASSWORD  password of ADMIN_EMAIL (admin@truss.local)
 * STATE           where seed writes and check reads      ./truss-e2e-state.json
 * SIGNUP          open or closed: what check expects     open
 * AGENTS          on, off or no-server: AI agent sign-in on
 * MCP             address of the MCP server for keys     BASE/mcp. Empty = skip
 * OAUTH           address of the OAuth2 server           skip when empty
 * RESOLVE         name=address, for a test name that is in no DNS
 * SERVICES        what the install has besides sign-in   storage,oauth,cache,gateway. core = none of them
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dns from "node:dns";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const env = process.env;
const BASE = (env.BASE || "http://localhost:3000").replace(/\/$/, "");
const STATE = env.STATE || "truss-e2e-state.json";
const ADMIN = env.ADMIN_EMAIL || "admin@truss.local";
const MCP = env.MCP ?? `${BASE}/mcp`;
const SERVICES = (env.SERVICES || "storage,oauth,cache,gateway").split(",");
const has = (service) => SERVICES.includes(service);
const PASSWORD = "Upgrade-check-9471-pass";
const ANSWERING_URL = "http://example.com/hook"; // refuses every POST at once. A silent address would slow the webhook down
const HOOK_URL = "http://example.com:81/hook"; // public, as Truss requires, but nothing answers on this port

if (env.RESOLVE) {
  const [name, address] = env.RESOLVE.split("="), real = dns.lookup;
  dns.lookup = (host, options, cb) => {
    if (host !== name) return real(host, options, cb);
    if (typeof options === "function") return options(null, address, 4);
    return options.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4);
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function step(name, fn) {
  const from = Date.now();
  try {
    const note = await fn();
    console.log(`ok    ${name}${typeof note === "string" ? ` (${note})` : ""} ${Date.now() - from}ms`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${String(e.message).split("\n").slice(0, 4).join(" ").slice(0, 400)}`);
  }
}
async function until(what, fn, seconds = 30) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) {
    try { const value = await fn(); if (value) return value; } catch (e) { last = e; }
  }
  throw new Error(`${what} did not happen in ${seconds}s${last ? `: ${last.message}` : ""}`);
}

/** A browser-like client. Give it the cookies of an earlier one to continue that session. */
function browser(cookies = {}) {
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(path.startsWith("http") ? path : BASE + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(Object.keys(cookies).length ? { cookie: Object.entries(cookies).map((c) => c.join("=")).join("; ") } : {}),
        ...(cookies.truss_csrf ? { "x-csrf-token": cookies.truss_csrf } : {}), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0], at = pair.indexOf("=");
      if (pair.slice(at + 1)) cookies[pair.slice(0, at)] = pair.slice(at + 1); else delete cookies[pair.slice(0, at)];
    }
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data, headers: res.headers };
  };
  const good = async (method, path, body, headers) => {
    const r = await call(method, path, body, headers);
    assert.ok(r.status < 300, `${method} ${path} answered ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
    return r.data;
  };
  return { call, good, cookies };
}

async function login(email, password) {
  const b = browser();
  const flow = await b.good("GET", "/api/auth/login");
  const r = await b.call("POST", "/api/auth/login", { flowId: flow.id, method: "password", identifier: email, password });
  assert.equal(r.status, 200, `sign-in of ${email} answered ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
  await b.good("GET", "/api/auth/session");
  return b;
}
async function register(email, extra = {}) {
  const b = browser();
  const flow = await b.call("GET", "/api/auth/register");
  const r = await b.call("POST", "/api/auth/register", { flowId: flow.data?.id || "none", method: "password", traits: { email }, password: PASSWORD, ...extra });
  if (r.status === 200) await b.good("GET", "/api/auth/session");
  return { ...b, result: r };
}
/** The workspace is made just after the first sign-in, so wait for it. */
const workspace = (b) => until("the default workspace", async () => {
  const { orgs } = await b.good("GET", "/api/orgs");
  const { projects } = await b.good("GET", "/api/projects");
  return orgs[0] && projects[0] && { org: orgs[0], project: projects[0] };
});
const key = (secret) => ({
  call: (method, path, body) => browser().call(method, path, body, { apikey: secret }),
  good: (method, path, body) => browser().good(method, path, body, { apikey: secret }),
});

/** Opens /realtime and collects what arrives. */
async function live({ apikey, cookies, base = BASE }) {
  const url = `${base.replace(/^http/, "ws")}/realtime${apikey ? `?apikey=${encodeURIComponent(apikey)}` : ""}`;
  const ws = new WebSocket(url, cookies ? { headers: { cookie: `truss_session=${cookies.truss_session}` } } : {});
  const seen = [];
  let closed = null;
  ws.addEventListener("message", (m) => seen.push(JSON.parse(m.data)));
  ws.addEventListener("close", (e) => { closed = e.code || true; });
  await until("the live connection", () => { if (closed) throw new Error(`closed ${closed}`); return seen.some((m) => m.type === "connected"); }, 15);
  return { ws, seen, closed: () => closed, send: (m) => ws.send(JSON.stringify(m)) };
}

async function mcp(auth, method, params) {
  const res = await fetch(MCP, {
    method: "POST", signal: AbortSignal.timeout(30_000),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
  });
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  let data = null;
  try { data = JSON.parse(line ? line.slice(5) : text); } catch { /* reported by the caller */ }
  return { status: res.status, data, headers: res.headers };
}
async function mcpSql(auth, sql) {
  const r = await mcp(auth, "tools/call", { name: "truss_run_sql", arguments: { sql } });
  assert.equal(r.status, 200, `MCP answered ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
  const { result } = r.data;
  assert.ok(!result.isError, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text).rows;
}

async function healthy() {
  await until("health", async () => (await browser().call("GET", "/api/health")).status === 200, 240);
  await until("the sign-in service", async () => (await browser().call("GET", "/api/auth/login")).data?.id, 120);
}

// ─── seed ───

async function seed() {
  const run = crypto.randomBytes(3).toString("hex");
  const s = { run, adminPassword: env.ADMIN_PASSWORD, member: `member-${run}@acme.test`, invitee: `invitee-${run}@acme.test` };
  const must = async (name, fn) => { await step(name, fn); if (failed) { console.log("seed stopped"); process.exit(1); } };
  let admin;
  await must("health", healthy);
  // The admin is created just after the API starts to answer.
  await must("admin signs in", async () => { admin = await until("the first sign-in", () => login(ADMIN, env.ADMIN_PASSWORD), 60); });
  await must("admin's workspace exists", async () => { const w = await workspace(admin); s.org = w.org.id; s.project = w.project.id; s.bucket = w.project.bucket_name; });
  await must("project keys", async () => {
    const p = await admin.good("GET", `/api/projects/${s.project}`);
    const project = p.project || p;
    s.projectAnon = project.anon_key; s.projectService = project.service_role_key;
    assert.match(s.projectService, /^truss_sk_/);
  });
  await must("API keys", async () => {
    s.service = (await admin.good("POST", "/api/keys", { keyType: "service_role", label: "e2e service" })).secret;
    s.anon = (await admin.good("POST", "/api/keys", { keyType: "anon", label: "e2e anon" })).secret;
  });
  await must("tables, rows and row security", async () => {
    const statements = [
      "create table notes (id int primary key, body text not null)",
      "insert into notes select g, 'note ' || g from generate_series(1, 250) g",
      "create table private_notes (id int primary key, body text, is_public boolean not null)",
      "insert into private_notes values (1, 'open', true), (2, 'hidden', false), (3, 'open too', true)",
      "alter table private_notes enable row level security",
      "create policy public_only on private_notes for select using (is_public)",
      "grant select on private_notes to anon, authenticated",
    ].map((sql) => ({ sql }));
    await key(s.service).good("POST", "/v1/sql/transaction", { statements });
    s.notes = 250;
  });
  if (env.SIGNUP !== "closed") {
    await must("a second person signs up with their own data", async () => {
      const m = await register(s.member);
      assert.equal(m.result.status, 200, JSON.stringify(m.result.data).slice(0, 200));
      const w = await workspace(m);
      s.memberOrg = w.org.id;
      assert.notEqual(s.memberOrg, s.org);
      s.memberKey = (await m.good("POST", "/api/keys", { keyType: "service_role", label: "member" })).secret;
      await key(s.memberKey).good("POST", "/v1/sql/transaction", { statements: [{ sql: "create table mine (id int primary key)" }, { sql: "insert into mine values (7)" }] });
      s.memberCookies = m.cookies;
    });
  } else s.member = null;
  await must("webhook", async () => { s.webhook = (await admin.good("POST", "/api/webhooks", { name: "e2e", table_name: "notes", url: ANSWERING_URL, events: ["INSERT"] })).webhook.id; });
  await must("queue with waiting messages", async () => {
    s.queue = `kept-${run}`;
    const made = await key(s.service).call("POST", "/v1/queues", { name: s.queue });
    if (made.status === 404) { s.queue = null; return "this version has no queues"; }
    assert.equal(made.status, 201, JSON.stringify(made.data));
    await key(s.service).good("POST", `/v1/queues/${s.queue}/messages`, { messages: Array.from({ length: 50 }, (_, n) => ({ body: { n } })) });
  });
  await must("realtime is on for a table", () => admin.good("POST", "/api/realtime/subscribe", { schema: "public", table: "notes" }));
  await must("feature flag", async () => {
    s.flag = `flag-${run}`;
    await admin.good("POST", "/api/flags", { flagKey: s.flag, defaultVariant: "on" });
    await admin.good("PATCH", `/api/flags/${s.flag}/toggle`);
    s.flagRow = (await admin.good("GET", `/api/flags/${s.flag}`)).flag;
  });
  await must("saved query", async () => { await admin.good("POST", "/api/sql/saved-queries", { name: `saved ${run}`, sql: "select 1" }); });
  await must("pending invitation", async () => { s.invite = (await admin.good("POST", `/api/orgs/${s.org}/invite`, { email: s.invitee, role: "member" })).token; });
  if (has("storage")) {
    await must("stored file", async () => {
      await admin.good("GET", "/api/storage/buckets");
      s.file = `kept ${run} `.repeat(2000);
      await admin.good("POST", `/api/storage/buckets/${s.bucket}/objects/upload-text`, { key: "docs/kept.txt", content: s.file });
    });
  }
  if (has("oauth")) {
    await must("OAuth2 client", async () => {
      const c = await admin.good("POST", "/api/hydra/clients", { client_name: `client ${run}`, grant_types: ["client_credentials"], response_types: ["token"], scope: "read", token_endpoint_auth_method: "client_secret_post" });
      s.oauth = { id: c.client_id, secret: c.client_secret };
      await oauthToken(s.oauth);
    });
  }
  await must("database backup", async () => {
    await admin.good("POST", "/api/backups/snapshot", {});
    s.backups = await until("the backup", async () => { const { backups } = await admin.good("GET", "/api/backups"); return backups.some((b) => b.status === "completed") && backups.length; }, 90);
  });
  // Left open on purpose: it has to survive an upgrade.
  s.adminCookies = admin.cookies;
  writeFileSync(STATE, JSON.stringify(s, null, 1), { mode: 0o600 });
}

async function oauthToken({ id, secret }) {
  if (!env.OAUTH) return "token not requested: OAUTH is empty";
  const res = await fetch(`${env.OAUTH.replace(/\/$/, "")}/oauth2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret, scope: "read" }) });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data).slice(0, 200));
  assert.ok(data.access_token);
}

// ─── check ───

async function check() {
  const s = JSON.parse(readFileSync(STATE, "utf8"));
  const mark = 1_000_000 + (Date.now() % 1_000_000_000);
  let admin;
  await step("health", healthy);
  await step("the session that was open still works", async () => {
    const r = await until("an answer", async () => { const r = await browser({ ...s.adminCookies }).call("GET", "/api/auth/session"); return r.status < 500 && r; });
    assert.equal(r.status, 200, `answered ${r.status}`);
  });
  await step("admin signs in with the same password", async () => { admin = await login(ADMIN, s.adminPassword); });
  if (!admin) return;
  if (process.env.RESTORED) await step("after a restore, queues wait until someone resumes them", async () => {
    assert.equal((await admin.good("GET", "/api/queues")).on_hold, true);
    assert.equal((await key(s.service).call("POST", `/v1/queues/${s.queue}/pull`, {})).status, 409);
    assert.equal((await admin.good("POST", "/api/queues/resume", { clear: false })).resumed, true);
    assert.equal((await admin.good("GET", "/api/queues")).on_hold, false);
  });
  await step("a wrong password is refused", () => assert.rejects(login(ADMIN, "not-the-password-1")));
  await step("admin rights, organization and project are kept", async () => {
    const session = await admin.good("GET", "/api/auth/session");
    assert.equal(session.tenant.isAdmin, true);
    const w = await workspace(admin);
    assert.deepEqual([w.org.id, w.project.id], [s.org, s.project]);
  });
  await step("the stored project key can still be decrypted", async () => {
    const p = await admin.good("GET", `/api/projects/${s.project}`);
    assert.equal((p.project || p).service_role_key, s.projectService);
  });
  await step("API keys work, and see all rows", async () => {
    for (const k of [s.service, s.projectService]) {
      const { rows } = await key(k).good("POST", "/v1/sql", { sql: "select count(*)::int as n from notes where id <= 250" });
      assert.equal(rows[0].n, s.notes);
    }
    assert.equal((await key("truss_sk_wrong").call("POST", "/v1/sql", { sql: "select 1" })).status, 403);
  });
  await step("row security: the public key sees only public rows", async () => {
    const ids = async (k) => (await key(k).good("GET", "/v1/db/private_notes?order=id.asc")).map((r) => r.id);
    assert.deepEqual(await ids(s.anon), [1, 3]);
    assert.deepEqual(await ids(s.service), [1, 2, 3]);
    assert.equal((await key(s.anon).call("POST", "/v1/sql", { sql: "select 1" })).status, 403);
  });
  await step("SQL in the console, read-only", async () => {
    assert.equal((await admin.good("POST", "/api/sql/query", { sql: "select count(*)::int as n from notes where id <= 250" })).rows[0].n, s.notes);
    assert.ok((await admin.call("POST", "/api/sql/query", { sql: "delete from notes" })).status >= 400);
  });
  if (s.member) {
    await step("the second person's account and data are kept, and separate", async () => {
      const m = await login(s.member, PASSWORD);
      assert.equal((await workspace(m)).org.id, s.memberOrg);
      assert.deepEqual((await key(s.memberKey).good("GET", "/v1/db/mine")), [{ id: 7 }]);
      assert.equal((await key(s.memberKey).call("GET", "/v1/db/notes")).status, 400);
      assert.equal((await browser({ ...s.memberCookies }).call("GET", "/api/auth/session")).status, 200);
    });
  }
  await step("realtime: a session and a service key receive a new row", async () => {
    await until("the connection for live updates", async () => (await admin.good("GET", "/api/realtime/status")).connected);
    const [a, b] = [await live({ cookies: admin.cookies }), await live({ apikey: s.service })];
    b.send({ type: "subscribe", table: "notes", events: ["INSERT"] });
    if (env.REALTIME !== "0.5.0") await until("the subscription", () => b.seen.some((m) => m.type === "subscribed"));
    await key(s.service).good("POST", "/v1/db/notes", { id: mark, body: "live" });
    for (const c of [a, b]) await until("the event", () => c.seen.some((m) => m.type === "INSERT" && m.new?.id === mark), 10);
    await sleep(500);
    for (const c of [a, b]) assert.equal(c.seen.filter((m) => m.new?.id === mark).length, 1, "the event came more than once");
    a.ws.close(); b.ws.close();
  });
  await step("webhook fires once for the new row", async () => {
    const mine = async () => (await admin.good("GET", `/api/webhooks/${s.webhook}/logs`)).logs.filter((l) => l.payload?.new?.id === mark);
    await until("a delivery attempt", async () => (await mine()).length, 45);
    await sleep(3000);
    assert.equal((await mine()).length, 1);
  });
  const q = (k, queue) => (action, body = {}) => key(k).good("POST", `/v1/queues/${queue}/${action}`, body);
  if (s.queue) {
    await step("queue: every waiting message is kept", async () => {
      const post = q(s.service, s.queue), got = new Set();
      while (got.size < 50) {
        const { messages } = await post("pull", { max_messages: 100, wait_seconds: 3 });
        assert.ok(messages.length, `only ${got.size} of 50 are left`);
        for (const m of messages) got.add(m.body.n);
        await post("ack", { acks: messages.map((m) => ({ lease_id: m.lease_id })) });
      }
      await post("messages", { messages: Array.from({ length: 50 }, (_, n) => ({ body: { n } })) }); // for the next check
    });
  }
  await step("queue: send, retry, give up, send again, finish", async () => {
    const name = `jobs-${mark}`, post = q(s.service, name);
    await key(s.service).good("POST", "/v1/queues", { name, max_attempts: 2, retry_delay_seconds: 1 });
    const { messages: [{ id }] } = await post("messages", { messages: [{ body: { mark }, idempotency_key: "once" }] });
    assert.equal((await post("messages", { messages: [{ body: { mark }, idempotency_key: "once" }] })).messages[0].id, id);
    const fail = async () => { const [m] = (await post("pull", { wait_seconds: 15 })).messages; await post("ack", { retries: [{ lease_id: m.lease_id, error: "not yet" }] }); return m.attempt; };
    assert.deepEqual([await fail(), await fail()], [1, 2]);
    const look = async () => (await admin.good("GET", `/api/queues/${name}/messages/${id}`)).message;
    assert.equal((await look()).state, "dead");
    assert.equal((await post("redrive")).resent, 1);
    const [m] = (await post("pull", { wait_seconds: 15 })).messages;
    await post("ack", { acks: [{ lease_id: m.lease_id }] });
    const end = await look();
    assert.deepEqual([end.state, end.history.length], ["done", 2]);
  });
  await step("queue: SQL sends with the data, or not at all", async () => {
    const name = `sql-${mark}`, post = q(s.service, name);
    await key(s.service).good("POST", "/v1/queues", { name });
    const send = (body) => ({ sql: `select truss_queue.send('${name}', $1::jsonb)`, params: [JSON.stringify(body)] });
    await key(s.service).good("POST", "/v1/sql/transaction", { statements: [send("kept")] });
    assert.ok((await key(s.service).call("POST", "/v1/sql/transaction", { statements: [send("gone"), { sql: "select 1/0" }] })).status >= 400);
    assert.deepEqual((await post("pull", { max_messages: 10, wait_seconds: 5 })).messages.map((m) => m.body), ["kept"]);
  });
  await step("queue: a queue key does only what it was made for", async () => {
    const name = `scoped-${mark}`;
    await key(s.service).good("POST", "/v1/queues", { name });
    const made = await admin.good("POST", "/api/keys", { keyType: "queue", label: "e2e", permissions: ["send"], queues: [name] });
    await q(made.secret, name)("messages", { messages: [{ body: 1 }] });
    const refused = [["POST", `/v1/queues/${name}/pull`, {}], ["GET", "/v1/db/notes"], ["POST", "/v1/sql", { sql: "select 1" }], ["GET", "/v1/keys"]];
    for (const [method, path, body] of refused) assert.equal((await key(made.secret).call(method, path, body)).status, 403, path);
    assert.equal((await key(s.anon).call("GET", "/v1/queues")).status, 403);
    if (s.memberKey) assert.ok(!JSON.stringify((await key(s.memberKey).good("GET", "/v1/queues"))).includes(name), "another workspace sees this queue");
    await admin.good("DELETE", `/api/keys/${made.key.id}`);
  });
  await step("queue: a URL that does not answer is tried, and private addresses are refused", async () => {
    const name = `url-${mark}`;
    await key(s.service).good("POST", "/v1/queues", { name });
    assert.equal((await admin.call("PUT", `/api/queues/${name}/push`, { url: "http://truss-api:8787/" })).status, 400);
    assert.match((await admin.good("PUT", `/api/queues/${name}/push`, { url: HOOK_URL, timeout_seconds: 2 })).signing_secret, /^whsec_/);
    const { messages: [{ id }] } = await q(s.service, name)("messages", { messages: [{ body: 1 }] });
    await until("a delivery attempt", async () => (await admin.good("GET", `/api/queues/${name}/messages/${id}`)).message.history.length, 45);
    await admin.good("DELETE", `/api/queues/${name}`);
  });
  await step("feature flag is kept and evaluates", async () => {
    const { flag } = await admin.good("GET", `/api/flags/${s.flag}`);
    assert.equal(flag.state, s.flagRow.state);
    assert.deepEqual(flag.variants, s.flagRow.variants);
    const r = await admin.good("POST", "/api/flags/evaluate", { flagKey: s.flag, context: {} });
    assert.notEqual(r.value ?? r.result?.value, undefined, JSON.stringify(r).slice(0, 200));
  });
  await step("saved query and backups are kept", async () => {
    assert.ok(JSON.stringify(await admin.good("GET", "/api/sql/saved-queries")).includes(`saved ${s.run}`));
    assert.ok((await admin.good("GET", "/api/backups")).backups.length >= s.backups);
  });
  if (has("storage")) {
    await step("stored file downloads unchanged, and a new one uploads", async () => {
      const text = async (name) => {
        const link = await admin.good("POST", `/api/storage/buckets/${s.bucket}/objects/presign-download`, { key: name });
        const res = await fetch(new URL(link.url, BASE), { headers: link.headers || {} });
        assert.equal(res.status, 200, `download answered ${res.status}`);
        return res.text();
      };
      assert.ok((await text("docs/kept.txt")) === s.file, "the file changed");
      await admin.good("POST", `/api/storage/buckets/${s.bucket}/objects/upload-text`, { key: `new-${mark}.txt`, content: "new" });
      assert.equal(await text(`new-${mark}.txt`), "new");
    });
  }
  if (has("oauth")) {
    await step("OAuth2 client is kept and gets a token", async () => {
      // After a database restart Hydra fails once for each old connection. Say so, and expect it to recover.
      let failures = 0;
      await until("an answer from the OAuth2 server", async () => {
        const r = await admin.call("GET", `/api/hydra/clients/${s.oauth.id}`);
        if (r.status >= 500) failures++;
        return r.data.client_id === s.oauth.id;
      }, 20);
      return (await oauthToken(s.oauth)) || (failures ? `${failures} failed request(s) first` : undefined);
    });
  }
  if (has("cache")) {
    await step("cache", async () => {
      await admin.good("PUT", `/api/cache/keys/e2e-${mark}`, { value: "v", ttl: 60 });
      assert.equal((await admin.good("GET", `/api/cache/keys/e2e-${mark}`)).value, "v");
    });
  }
  if (has("gateway")) {
    await step("permissions and gateway services answer", async () => {
      await admin.good("GET", "/api/keto/health");
      await admin.good("GET", "/api/oathkeeper/health");
    });
    if (env.GATEWAY) await step("gateway: a public rule does not open a protected one", async () => {
      const rule = (id, handler) => admin.good("PUT", "/api/oathkeeper/rules", {
        id: `e2e-${id}`, match: { url: `http://example.com/${id}/<**>`, methods: ["GET"] }, authenticators: [{ handler }],
        authorizer: { handler: "allow" }, mutators: [{ handler: "noop" }], upstream: { url: "http://example.com" },
      });
      await rule("public", "anonymous");
      await rule("members", "cookie_session");
      // fetch() would tidy the path before sending it
      const status = (path) => new Promise((resolve, reject) => {
        const [host, port] = env.GATEWAY.split(":");
        http.get({ host, port, path, headers: { host: "example.com" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
      });
      await until("the rules to work", async () => (await status("/members/a")) === 401);
      assert.ok(![401, 403, 502].includes(await status("/public/a")), "the public rule does not work");
      for (const path of ["/public/../members/a", "/public/%2e%2e/members/a", "/public/..%2fmembers/a"]) assert.equal(await status(path), 401, path);
    });
  }
  const closed = env.SIGNUP === "closed";
  await step(`sign-up is ${closed ? "closed" : "open"}`, async () => {
    const { data } = await browser().call("GET", "/api/auth/session");
    if (env.REALTIME !== "0.5.0") assert.equal(data.signupEnabled, !closed);
    const { result } = await register(`new-${mark}@acme.test`);
    assert.equal(result.status, closed ? 403 : 200, JSON.stringify(result.data).slice(0, 200));
  });
  if (!s.inviteUsed && env.USE_INVITE !== "no") {
    await step("the pending invitation still brings its person in", async () => {
      const b = await register(s.invitee, { invite: s.invite });
      assert.equal(b.result.status, 200, JSON.stringify(b.result.data).slice(0, 200));
      assert.equal((await b.good("POST", `/api/invites/${s.invite}/accept`)).org_id, s.org);
      const members = await admin.good("GET", `/api/orgs/${s.org}/members`);
      assert.ok(JSON.stringify(members).includes(s.invitee));
      s.inviteUsed = true;
      writeFileSync(STATE, JSON.stringify(s, null, 1));
    });
  }
  const agents = env.AGENTS || "on";
  if (MCP) {
    await step("MCP works with a service key, and refuses without one", async () => {
      if (agents === "no-server") return assert.equal((await mcp(s.service, "tools/list")).status, 503);
      const tools = (await mcp(s.service, "tools/list")).data.result.tools;
      assert.ok(tools.length > 10);
      assert.equal(Number((await mcpSql(s.service, "select count(*) as n from notes where id <= 250"))[0].n), s.notes);
      assert.equal((await mcp(null, "tools/list")).status, 401);
      return `${tools.length} tools`;
    });
  }
  await step(`AI agent sign-in is ${agents}`, () => (agents === "on" ? agentSignIn(admin, s) : agentsOff(agents)));
  await sessions();
}

async function agentsOff(mode) {
  const { status } = await browser().call("GET", "/.well-known/oauth-authorization-server");
  if (mode === "off") assert.equal(status, 404);
  return `discovery answers ${status}`;
}

/** The whole path an AI app takes: discover, register, approve in the browser, get a token, call a tool, be removed. */
async function agentSignIn(admin, s) {
  const refused = await mcp(null, "initialize");
  assert.equal(refused.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate"))?.[1];
  assert.ok(metadata, "no resource_metadata in WWW-Authenticate");
  const app = browser();
  const resource = await app.good("GET", metadata);
  const meta = await app.good("GET", `${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`);
  const redirect = "http://localhost:33418/callback";
  const client = await app.good("POST", meta.registration_endpoint, { client_name: "e2e agent", redirect_uris: [redirect] });
  const verifier = crypto.randomBytes(32).toString("base64url");
  const request = {
    client_id: client.client_id, redirect_uri: redirect, response_type: "code", state: "xyz", resource: resource.resource, scope: "database:read",
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  };
  const page = await app.call("GET", `${meta.authorization_endpoint}?${new URLSearchParams(request)}`);
  assert.equal(page.status, 302, `authorize answered ${page.status}: ${JSON.stringify(page.data).slice(0, 200)}`);
  assert.match(page.headers.get("location"), /\/connect\?/);
  const { redirect_to: back } = await admin.good("POST", "/api/agents/connect", { request, approve: true, project_id: s.project, permissions: { database: "read" } });
  const code = new URL(back).searchParams.get("code");
  const token = async (body) => {
    const res = await fetch(meta.token_endpoint, { method: "POST", body: new URLSearchParams({ client_id: client.client_id, resource: resource.resource, ...body }) });
    return { status: res.status, ...(await res.json()) };
  };
  const first = await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
  assert.equal(first.status, 200, JSON.stringify(first).slice(0, 200));
  assert.equal(Number((await mcpSql(first.access_token, "select count(*) as n from notes where id <= 250"))[0].n), s.notes);
  const write = await mcp(first.access_token, "tools/call", { name: "truss_execute_sql", arguments: { dry_run: false, statements: [{ sql: "delete from notes" }] } });
  assert.ok(write.data?.error || write.data?.result?.isError, "a read-only agent could write");
  const next = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token });
  assert.equal(next.status, 200, JSON.stringify(next).slice(0, 200));
  const { agents } = await admin.good("GET", "/api/agents");
  await admin.good("DELETE", `/api/agents/${agents.find((a) => a.name === "e2e agent").id}`);
  await until("the removed agent to be refused", async () => (await mcp(next.access_token, "tools/list")).status === 401, 20);
}

// ─── sessions ───

async function sessions() {
  await step("sign-out ends the session and its live connection", async () => {
    const password = env.ADMIN_PASSWORD || JSON.parse(readFileSync(STATE, "utf8")).adminPassword;
    const b = await login(ADMIN, password);
    const old = { ...b.cookies };
    const connection = await live({ cookies: old });
    assert.ok((await b.call("POST", "/api/auth/logout")).status < 300);
    const from = Date.now();
    // With several API servers the others may notice up to 30 seconds later.
    await until("the old session to end", async () => {
      const all = await Promise.all(Array.from({ length: 6 }, () => browser({ ...old }).call("GET", "/api/orgs")));
      return all.every((r) => r.status === 401);
    }, 45);
    const http = Date.now() - from;
    await until("the live connection to close", () => connection.closed(), 45);
    return `requests refused after ${http}ms, live connection closed after ${Date.now() - from}ms`;
  });
}

// ─── replicas ───

/** BASE and BASE2 are two API servers of one install. What happens through one has to show on the other. */
async function replicas() {
  const s = JSON.parse(readFileSync(STATE, "utf8"));
  const two = env.BASE2.replace(/\/$/, "");
  const run = crypto.randomBytes(3).toString("hex");
  let admin;
  const table = `replica_${run}`;
  const onTwo = (cookies) => browser({ ...cookies });
  await step("admin signs in through one, and the other knows the session", async () => {
    admin = await login(ADMIN, s.adminPassword);
    assert.equal((await onTwo(admin.cookies).good("GET", `${two}/api/auth/session`)).tenant.isAdmin, true);
  });
  if (!admin) return;
  if (env.SIGNUP !== "closed") {
    await step("a new person's first requests reach both at once: one workspace", async () => {
      const b = browser();
      const flow = await b.good("GET", "/api/auth/register");
      const made = await b.good("POST", "/api/auth/register", { flowId: flow.id, method: "password", traits: { email: `both-${run}@acme.test` }, password: PASSWORD });
      assert.ok(made);
      const first = await Promise.all(Array.from({ length: 12 }, (_, i) => onTwo(b.cookies).call("GET", `${i % 2 ? BASE : two}/api/${i % 3 ? "auth/session" : "orgs"}`)));
      assert.deepEqual([...new Set(first.map((r) => r.status))], [200]);
      const w = await workspace(b);
      for (const base of [BASE, two]) {
        assert.deepEqual((await onTwo(b.cookies).good("GET", `${base}/api/orgs`)).orgs.map((o) => o.id), [w.org.id]);
        assert.deepEqual((await onTwo(b.cookies).good("GET", `${base}/api/projects`)).projects.map((o) => o.id), [w.project.id]);
      }
    });
  }
  await step("realtime turned on through one reaches people on the other, once", async () => {
    await key(s.service).good("POST", "/v1/sql/transaction", { statements: [{ sql: `create table ${table} (id int primary key)` }] });
    const [a, b] = [await live({ cookies: admin.cookies }), await live({ cookies: admin.cookies, base: two })];
    await admin.good("POST", "/api/realtime/subscribe", { schema: "public", table });
    await sleep(1000);
    await key(s.service).good("POST", `/v1/db/${table}`, { id: 1 });
    for (const c of [a, b]) await until("the event", () => c.seen.some((m) => m.table === table && m.new?.id === 1), 10);
    await sleep(1000);
    for (const c of [a, b]) assert.equal(c.seen.filter((m) => m.table === table && m.new?.id === 1).length, 1);
    a.ws.close(); b.ws.close();
  });
  await step("a webhook made through one is delivered once", async () => {
    const { webhook } = await admin.good("POST", "/api/webhooks", { name: "replicas", table_name: table, url: HOOK_URL, events: ["INSERT"] });
    await sleep(1000);
    await key(s.service).good("POST", `${two}/v1/db/${table}`, { id: 2 });
    const logs = async () => (await onTwo(admin.cookies).good("GET", `${two}/api/webhooks/${webhook.id}/logs`)).logs;
    await until("a delivery attempt", async () => (await logs()).length, 45);
    await sleep(12_000); // a second server would need the same time to give up on the address
    assert.equal((await logs()).length, 1);
    await admin.good("DELETE", `/api/webhooks/${webhook.id}`);
  });
  await step("a queue made through one works on both, in order, with each message handled once", async () => {
    const name = `both-${run}`, post = (base, action, body = {}) => key(s.service).good("POST", `${base}/v1/queues/${name}/${action}`, body);
    await key(s.service).good("POST", "/v1/queues", { name, type: "ordered" });
    const waiting = post(two, "pull", { wait_seconds: 15 });
    await sleep(500);
    await post(BASE, "messages", { messages: [{ body: "first", ordering_key: "x" }] });
    const from = Date.now(), { messages: [first] } = await waiting;
    assert.equal(first.body, "first");
    const waited = Date.now() - from;
    await post(BASE, "ack", { acks: [{ lease_id: first.lease_id }] });
    await post(two, "messages", { messages: Array.from({ length: 60 }, (_, n) => ({ body: n, ordering_key: `k${n % 6}` })) });
    const seen = [];
    await Promise.all([BASE, two, BASE, two].map(async (base) => {
      while (seen.length < 60) {
        const { messages } = await post(base, "pull", { max_messages: 5, wait_seconds: 2 });
        for (const m of messages) { seen.push(m.body); await post(base, "ack", { acks: [{ lease_id: m.lease_id }] }); }
      }
    }));
    assert.equal(new Set(seen).size, 60);
    assert.equal(seen.length, 60);
    for (let k = 0; k < 6; k++) { const mine = seen.filter((n) => n % 6 === k); assert.deepEqual(mine, [...mine].sort((a, b) => a - b)); }
    return `a waiting worker on the other server got it after ${waited}ms`;
  });
  await step("a key removed through one stops working on the other", async () => {
    const made = await admin.good("POST", "/api/keys", { keyType: "service_role", label: "replicas" });
    const use = () => key(made.secret).call("POST", `${two}/v1/sql`, { sql: "select 1" });
    assert.equal((await use()).status, 200);
    await admin.good("DELETE", `/api/keys/${made.key.id}`);
    const from = Date.now();
    await until("the removed key to be refused", async () => (await use()).status === 403, 60);
    return `after ${Date.now() - from}ms`;
  });
  await step("sign-out through one ends the session and live connection on the other", async () => {
    const old = { ...admin.cookies };
    const c = await live({ cookies: old, base: two });
    assert.ok((await admin.call("POST", "/api/auth/logout")).status < 300);
    const from = Date.now();
    await until("the other server to refuse the session", async () => (await onTwo(old).call("GET", `${two}/api/orgs`)).status === 401, 45);
    const http = Date.now() - from;
    await until("the live connection to close", () => c.closed(), 45);
    return `requests refused after ${http}ms, live connection closed after ${Date.now() - from}ms`;
  });
}

const commands = { seed, check, sessions, replicas };
if (!commands[process.argv[2]]) { console.log("Use: truss.mjs seed | check | sessions | replicas"); process.exit(2); }
await commands[process.argv[2]]();
console.log(failed ? `\n${failed} step(s) failed` : "\nAll steps passed");
process.exit(failed ? 1 : 0);
