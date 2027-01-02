// The files flagd and Oathkeeper watch. Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const dir = mkdtempSync(join(tmpdir(), "truss-files-"));
const FLAGS = join(dir, "flags.flagd.json"), RULES = join(dir, "rules.json");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
let server, oathkeeper, pool;

before(async () => {
  if (!URL_) return;
  // Loads whatever is in the file, like Oathkeeper's admin API
  oathkeeper = await listen(express().get("/rules/:id", (req, res) => { const r = read(RULES).find((x) => x.id === req.params.id); return r ? res.json(r) : res.status(404).json({}); }));
  Object.assign(process.env, { DATABASE_URL: URL_, FLAGD_CONFIG_PATH: FLAGS, OATHKEEPER_RULES_PATH: RULES, FLAGD_URL: "http://127.0.0.1:1", OATHKEEPER_ADMIN_URL: `http://127.0.0.1:${oathkeeper.address().port}` });
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.tenant = { id: req.headers["x-tenant"] || "files-a", isAdmin: true }; next(); });
  app.use((await import("../../src/routes/flags.js")).router, (await import("../../src/routes/oathkeeper.js")).router);
  server = await listen(app);
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  pool = (await import("../../src/lib/state.js")).getPool();
});

after(async () => {
  rmSync(dir, { recursive: true, force: true });
  if (!URL_) return;
  for (const table of ["feature_flags", "flag_environments", "flag_segments", "gateway_rules", "audit_logs"]) await pool.query(`DELETE FROM truss_internal.${table} WHERE tenant_id LIKE 'files-%'`);
  server.close(); oathkeeper.close(); await pool.end();
});

const api = async (method, path, body, tenant = "files-a") => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { "content-type": "application/json", "x-tenant": tenant }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const rule = (id, url, over = {}) => ({ id, match: { url, methods: ["GET"] }, authenticators: [{ handler: "noop" }], authorizer: { handler: "allow" }, mutators: [{ handler: "noop" }], upstream: { url: "http://93.184.216.34" }, ...over });

test("a flag change is in the file when the request returns", opts, async () => {
  assert.equal((await api("POST", "/api/flags", { key: "new" })).status, 201);
  assert.equal(read(FLAGS).flags["files-a:new"].state, "DISABLED");
  assert.ok(read(FLAGS).flags["truss-healthcheck"]);
  await api("PATCH", "/api/flags/new/toggle");
  await api("PUT", "/api/flags/new", { variants: [{ key: "on", value: true }, { key: "off", value: false }], rollout: { percentage: 25 } });
  const saved = read(FLAGS).flags["files-a:new"];
  assert.equal(saved.state, "ENABLED");
  assert.match(JSON.stringify(saved.targeting), /\["in",2500\]/);
  assert.equal((await api("GET", "/api/flags/new")).body.flag.rollout.percentage, 25);
  assert.equal(statSync(FLAGS).mode & 0o777, 0o644);
});

test("without flagd, a flag with targeting rules gives its default", opts, async () => {
  await api("PUT", "/api/flags/new", { rollout: { percentage: 100 }, targeting: { if: [{ "==": [{ var: "plan" }, "pro"] }, "on", "off"] } });
  const { body } = await api("POST", "/api/flags/evaluate", { flagKey: "new", context: { plan: "free" } });
  assert.deepEqual([body.value, body.reason], [false, "ERROR"]);
});

test("one broken flag is left out and named, and a bad one is refused", opts, async () => {
  await pool.query(`INSERT INTO truss_internal.feature_flags (flag_key, variants, tenant_id) VALUES ('broken', '[]', 'files-b')`);
  assert.equal((await api("POST", "/api/flags", { key: "bad", variants: { on: true } })).status, 400);
  const sync = await api("POST", "/api/flags/sync", {}, "files-b");
  assert.deepEqual(sync.body.skipped.map((s) => s.flagKey), ["broken"]);
  assert.deepEqual((await api("POST", "/api/flags/sync")).body.skipped, [], "another tenant's problem is not shown");
  assert.ok(read(FLAGS).flags["files-a:new"]);
});

test("a rule is written, changed and removed, and a host cannot be shared by tenants", opts, async () => {
  const put = (r, tenant) => api("PUT", "/api/oathkeeper/rules", r, tenant);
  const saved = await put(rule("one", "http://93.184.216.34/a/<**>"));
  assert.equal(saved.status, 200, saved.body.error);
  assert.deepEqual(read(RULES).map((r) => r.id), ["files-a:one"]);
  assert.equal((await put(rule("two", "http://93.184.216.34/b"), "files-b")).status, 409);
  assert.equal((await put(rule("two", "http://1.1.1.1/"), "files-b")).status, 200);
  assert.deepEqual((await api("GET", "/api/oathkeeper/rules")).body.map((r) => [r.id, r.authorizer.handler]), [["one", "allow"]]);
  assert.equal((await api("DELETE", "/api/oathkeeper/rules/one")).status, 200);
  assert.deepEqual(read(RULES).map((r) => r.id), ["files-b:two"]);
});

test("two API servers writing at once leave the newest state and no temporary file", opts, async () => {
  const servers = await Promise.all(["a", "b"].map((n) => import(`../../src/lib/shared-file.js?${n}`)));
  await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    await pool.query(`INSERT INTO truss_internal.flag_segments (segment_key, tenant_id) VALUES ($1, 'files-race')`, [`s${i}`]);
    await servers[i % 2].rebuildFile(pool, join(dir, "race.json"), async (db) => ({ content: (await db.query(`SELECT count(*)::int AS n FROM truss_internal.flag_segments WHERE tenant_id = 'files-race'`)).rows[0] }));
  }));
  assert.deepEqual(read(join(dir, "race.json")), { n: 20 });
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("a failed write reaches the caller, and the next refresh repairs it", { skip: opts.skip || (process.getuid?.() === 0 && "root can always write") }, async () => {
  chmodSync(dir, 0o555);
  const { status, body } = await api("POST", "/api/flags", { key: "late" }).finally(() => chmodSync(dir, 0o755));
  assert.equal(status, 500);
  assert.match(body.error, /saved, but flagd did not receive it \(EACCES\)/);
  assert.equal((await api("GET", "/api/flags/status")).body.syncError, "EACCES");
  await (await import("../../src/routes/flags.js")).refreshFlagd();
  assert.ok(read(FLAGS).flags["files-a:late"]);
});
