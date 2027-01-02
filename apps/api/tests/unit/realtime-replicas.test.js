// Two API servers share one database. What a person sets up through one has to work through the other.
// Needs a real Postgres (TEST_DATABASE_URL) and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const ORG = crypto.randomUUID();
const TABLE = `replica_notes_${crypto.randomBytes(3).toString("hex")}`;
let rt, db, other, push;

const until = async (what, check, seconds = 10) => {
  for (let i = 0; i < seconds * 20; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`${what} did not happen`);
};

/** A second API server with one signed-in browser connected to it. */
async function startServer() {
  const code = `
    const rt = await import(${JSON.stringify(new URL("../../src/lib/realtime.js", import.meta.url).href)});
    await rt.bootstrapRealtimeListener();
    (await import(${JSON.stringify(new URL("../../src/lib/queue-engine.js", import.meta.url).href)})).syncEngines();
    (await import(${JSON.stringify(new URL("../../src/lib/queue-push.js", import.meta.url).href)})).startPush();
    rt.realtimeClients.add({ readyState: 1, tenantId: ${JSON.stringify(ORG)}, send: (m) => console.log("EVENT" + m) });
    setInterval(() => console.log("CHANNELS" + rt.tenantChannels(${JSON.stringify(ORG)}).length), 100);
    console.log("READY");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: "error" }, stdio: ["ignore", "pipe", "inherit"] });
  const server = { child, ready: false, channels: 0, events: [] };
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === "READY") server.ready = true;
    if (line.startsWith("CHANNELS")) server.channels = Number(line.slice(8));
    if (line.startsWith("EVENT")) server.events.push(JSON.parse(line.slice(5)));
  });
  await until("the second server", () => server.ready, 20);
  return server;
}

before(async () => {
  if (!URL_) return;
  process.env.DATABASE_URL = URL_;
  db = (await import("../../src/lib/state.js")).getPool();
  rt = await import("../../src/lib/realtime.js");
  await (await import("../../src/lib/internal.js")).ensureInternalSchema();
  await db.query(`CREATE TABLE ${TABLE} (id int primary key)`);
  await rt.bootstrapRealtimeListener();
  push = await import("../../src/lib/queue-push.js");
  push.startPush();
  other = await startServer();
}, opts);

after(async () => {
  if (!URL_) return;
  other.child.kill();
  await push.stopPush(100);
  await (await import("../../src/lib/queue-engine.js")).stopEngines();
  await rt.closeRealtimeListeners();
  await db.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
  await db.query(`DELETE FROM truss_internal.realtime_subscriptions WHERE tenant_id = $1`, [ORG]);
  await db.query(`DELETE FROM truss_internal.webhooks WHERE tenant_id = $1`, [ORG]);
  await db.end();
});

test("a table turned on through one server sends its changes to people connected to the other", opts, async () => {
  await rt.subscribeTable({ schema: "public", table: TABLE, tenantId: ORG });
  await until("the other server to hear of the table", () => other.channels === 1);
  await db.query(`INSERT INTO ${TABLE} VALUES (1)`);
  await until("the event", () => other.events.some((e) => e.new?.id === 1));
});

test("a table turned off through one server is quiet on the other", opts, async () => {
  await rt.unsubscribeTable({ schema: "public", table: TABLE, tenantId: ORG });
  await until("the other server to forget the table", () => other.channels === 0);
});

test("a webhook is delivered once, however many servers there are", opts, async () => {
  const { rows: [webhook] } = await db.query(
    `INSERT INTO truss_internal.webhooks (name, table_schema, table_name, events, url, tenant_id) VALUES ('w', 'public', $1, '{INSERT}', 'http://127.0.0.1:1/', $2) RETURNING *`, [TABLE, ORG]);
  await rt.createWebhookTrigger(webhook);
  const second = await startServer(); // it restores every webhook when it starts
  const attempts = async () => (await db.query(`SELECT payload FROM truss_internal.webhook_logs WHERE webhook_id = $1`, [webhook.id])).rows;
  await db.query(`INSERT INTO ${TABLE} VALUES (2), (3)`);
  await until("the deliveries", async () => (await attempts()).length >= 2);
  await new Promise((r) => setTimeout(r, 1500));
  second.child.kill();
  const sent = await attempts();
  assert.deepEqual(sent.map((a) => a.payload.new.id).sort(), [2, 3]);
  assert.deepEqual(Object.keys(sent[0].payload).sort(), ["new", "ts", "type"], "the body people receive has not changed");
});
