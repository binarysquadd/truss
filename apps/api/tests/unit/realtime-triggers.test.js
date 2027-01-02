// Runs against a real Postgres when TEST_DATABASE_URL points at a throwaway one, and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const ORG_A = "11111111-1111-4111-8111-111111111111";
const LONG = "customer_invoices_archive_with_a_rather_long_name_2026";
const OTHER = "relcheck_other";
let rt, state, db, listener, notes;

// The trigger function as v0.4.0 wrote it.
const oldTrigger = (channel, table) => `
  CREATE SCHEMA IF NOT EXISTS truss_internal;
  CREATE OR REPLACE FUNCTION truss_internal.${channel}_fn() RETURNS trigger AS $$
  DECLARE payload jsonb;
  BEGIN
    payload := jsonb_build_object('type', TG_OP, 'new', row_to_json(NEW)::jsonb, 'ts', now());
    PERFORM pg_notify('${channel}', left(payload::text, 7900));
    RETURN COALESCE(NEW, OLD);
  END;
  $$ LANGUAGE plpgsql;
  CREATE TRIGGER "${channel}_trg" AFTER INSERT OR UPDATE OR DELETE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION truss_internal.${channel}_fn();`;

const until = async (check) => {
  for (let i = 0; i < 40; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail("nothing arrived in time");
};
const lastNote = async (sql) => {
  notes.length = 0;
  await db.query(sql);
  await until(() => notes.length);
  assert.ok(Buffer.byteLength(notes[0].payload) < 8000);
  return JSON.parse(notes[0].payload);
};

before(async () => {
  if (!URL_) return;
  state = await import("../../src/lib/state.js");
  state.setActiveDatabaseUrl(URL_);
  state.setPool(state.buildPool(URL_));
  rt = await import("../../src/lib/realtime.js");
  const { ensureInternalSchema } = await import("../../src/lib/internal.js");
  await ensureInternalSchema();
  db = state.getPool();
  await db.query(`CREATE TABLE ${LONG} (id serial PRIMARY KEY, note text)`);
  await db.query(`CREATE TABLE no_key (note text)`);
  notes = [];
  listener = new pg.Client({ connectionString: URL_ });
  await listener.connect();
  listener.on("notification", (n) => notes.push(n));
}, opts);

after(async () => {
  if (!URL_) return;
  await rt.closeRealtimeListeners();
  await (await import("../../src/lib/queue-engine.js")).stopEngines();
  await listener.end();
  state.evictPool(OTHER);
  await db.query(`DROP DATABASE IF EXISTS ${OTHER} WITH (FORCE)`);
  await db.query(`DROP TABLE IF EXISTS ${LONG}, no_key, order_items_history CASCADE`);
  await db.query(`DELETE FROM truss_internal.branches WHERE branch_db = $1`, [OTHER]);
  await db.query(`DELETE FROM truss_internal.realtime_subscriptions WHERE tenant_id = $1`, [ORG_A]);
  await db.end();
});

test("a long table name never blocks writes, and its events arrive", opts, async () => {
  await rt.createRealtimeTrigger("public", LONG, ORG_A);
  await listener.query(`LISTEN "${rt.realtimeChannelName("public", LONG, ORG_A)}"`);
  const event = await lastNote(`INSERT INTO ${LONG}(note) VALUES ('hi')`);
  assert.equal(event.table, LONG);
  assert.equal(event.type, "INSERT");
  assert.equal(event.new.note, "hi");
  assert.equal((await lastNote(`UPDATE ${LONG} SET note = 'b'`)).old.note, "hi");
  assert.equal((await lastNote(`DELETE FROM ${LONG}`)).old.note, "b");
});

test("a row too large for one event sends a valid short one with its key", opts, async () => {
  for (const value of ["é".repeat(5000), "x".repeat(20000), '"\\'.repeat(3000)]) {
    const { id } = (await lastNote(`INSERT INTO ${LONG}(note) VALUES ('')`)).new;
    const event = await lastNote({ text: `UPDATE ${LONG} SET note = $1 WHERE id = ${id}`, values: [value] });
    assert.equal(event.too_large, true);
    assert.deepEqual(event.key, { id });
    assert.equal("new" in event || "old" in event, false);
  }
});

test("a webhook event waits in the queue, with or without a primary key", opts, async () => {
  const hook = { id: "33333333-3333-4333-8333-333333333333", table_schema: "public", table_name: "no_key", events: ["INSERT"], db_name: null };
  await rt.createWebhookTrigger(hook);
  const queue = rt.webhookQueue(hook.id);
  const events = async () => (await db.query(`SELECT data->'body' AS body FROM truss_queue_engine.job WHERE name = $1 ORDER BY created_on`, [queue])).rows.map((r) => r.body);
  await db.query(`INSERT INTO no_key VALUES ('small')`);
  await db.query(`INSERT INTO no_key VALUES ($1)`, ["é".repeat(5000)]);
  await db.query(`INSERT INTO no_key VALUES ($1)`, ["x".repeat(200_000)]);
  const [small, medium, large] = await events();
  assert.equal(small.new.note, "small");
  assert.equal(medium.new.note.length, 5000);
  assert.deepEqual([large.too_large, large.key], [true, null]);
  await assert.rejects(rt.createWebhookTrigger({ ...hook, events: ["TRUNCATE"] }), /Unknown event/);

  // Someone without access to queues can still change the table, and a missing queue never fails the write.
  await db.query(`CREATE ROLE hook_writer; GRANT INSERT ON no_key TO hook_writer`);
  const client = await db.connect();
  try {
    await client.query(`SET ROLE hook_writer`);
    await client.query(`INSERT INTO no_key VALUES ('by writer')`);
  } finally { await client.query(`RESET ROLE`); client.release(); }
  assert.equal((await events()).at(-1).new.note, "by writer");
  await db.query(`DELETE FROM truss_queue.queues WHERE name = $1`, [queue]);
  await db.query(`INSERT INTO no_key VALUES ('kept')`);
  assert.equal((await db.query(`SELECT 1 FROM no_key WHERE note = 'kept'`)).rowCount, 1);
  await db.query(`REVOKE ALL ON no_key FROM hook_writer; DROP ROLE hook_writer`);
});

test("a failing notification does not fail the write", opts, async () => {
  const channel = rt.realtimeChannelName("public", LONG, ORG_A);
  const { rows: [{ def }] } = await db.query(`SELECT pg_get_functiondef('truss_internal.${channel}_fn'::regproc) AS def`);
  await db.query(def.replaceAll(channel + "'", "x".repeat(80) + "'"));
  await db.query(`INSERT INTO ${LONG}(note) VALUES ('kept')`);
  assert.equal((await db.query(`SELECT 1 FROM ${LONG} WHERE note = 'kept'`)).rowCount, 1);
});

test("starting up replaces the triggers of an older version, in every database", opts, async () => {
  await db.query(`CREATE DATABASE ${OTHER}`);
  await db.query(`INSERT INTO truss_internal.branches (parent_db, branch_db, label) VALUES ('x', '${OTHER}', 'b')`);
  const second = state.getPoolForDatabase(OTHER);
  const oldName = `truss_rt_${ORG_A}_public_order_items_history`.replaceAll("-", "_");
  const oldHook = "truss_wh_44444444_4444_4444_8444_444444444444";
  for (const p of [db, second]) {
    await p.query(`CREATE TABLE order_items_history (id serial PRIMARY KEY, note text)`);
    await p.query(oldTrigger(oldName, "order_items_history"));
    await p.query(oldTrigger(oldHook, "order_items_history"));
    await assert.rejects(p.query(`INSERT INTO order_items_history(note) VALUES ('a')`), /channel name too long/);
  }
  await db.query(`INSERT INTO truss_internal.realtime_subscriptions (schema_name, table_name, active, tenant_id) VALUES ('public', 'order_items_history', true, $1)`, [ORG_A]);

  await rt.bootstrapRealtimeListener();
  const ws = { readyState: 1, tenantId: ORG_A, got: [], send(m) { this.got.push(JSON.parse(m)); } };
  const stranger = { ...ws, tenantId: null, got: [] };
  rt.realtimeClients.add(ws).add(stranger);
  for (const p of [db, second]) {
    await p.query({ text: `INSERT INTO order_items_history(note) VALUES ($1)`, values: ["é".repeat(5000)] });
    const { rows } = await p.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'order_items_history'::regclass AND NOT tgisinternal`);
    assert.deepEqual(rows.map((r) => r.tgname), p === db ? [`${rt.realtimeChannelName("public", "order_items_history", ORG_A)}_trg`] : []);
  }
  await until(() => ws.got.length);
  assert.equal(ws.got[0].too_large, true);
  assert.equal(ws.got.length, 1);
  assert.equal(stranger.got.length, 0);
});
