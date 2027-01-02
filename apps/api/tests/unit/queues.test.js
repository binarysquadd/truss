// Queues end to end in one database. Needs a real Postgres (TEST_DATABASE_URL).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const database = `queues_${Date.now()}`;
const E = "truss_queue_engine";
let admin, state, engine, q, schema, pool;

before(async () => {
  if (!URL_) return;
  admin = new pg.Client(URL_);
  await admin.connect();
  await admin.query(`create database ${database}`);
  const url = new URL(URL_);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  state = await import("../../src/lib/state.js");
  schema = await import("../../src/lib/queue-schema.js");
  engine = await import("../../src/lib/queue-engine.js");
  q = await import("../../src/lib/queues.js");
  pool = state.getPool();
});

after(async () => {
  if (!URL_) return;
  await engine.stopEngines();
  await pool.end();
  await admin.query(`drop database ${database} with (force)`);
  await admin.end();
});

const send = (queue, ...messages) => q.sendMessages(null, queue, { messages });
const pull = async (queue, n = 1, wait = 0) => (await q.pullMessages(null, queue, { max_messages: n, wait_seconds: wait })).messages;
const settle = async (queue, input) => (await q.settleMessages(null, queue, input)).results.map((r) => r.status);
const code = (expected) => (err) => { assert.equal(err.code, expected, err.message); return true; };
const due = (queue) => pool.query(`update ${E}.job set start_after = now() where name = $1 and state < 'active'`, [queue]);

test("nothing runs in a database without queues", opts, async () => {
  assert.deepEqual(await q.listQueues(null), { queues: [], on_hold: false });
  await assert.rejects(pull("none"), code("queue_not_found"));
  assert.equal((await pool.query(`select to_regnamespace('${E}') as s`)).rows[0].s, null);
});

test("create, send, pull and finish", opts, async () => {
  const made = await q.createQueue(null, { name: "emails" });
  assert.equal(made.settings.max_attempts, 5);
  await assert.rejects(q.createQueue(null, { name: "emails" }), code("queue_exists"));
  const sent = await send("emails", { body: { to: "a" } }, { body: "text" }, { body: null });
  assert.deepEqual(sent.messages.map((m) => [m.status, m.duplicate]), [["accepted", false], ["accepted", false], ["accepted", false]]);
  const got = await pull("emails", 10);
  assert.deepEqual(new Set(got.map((m) => JSON.stringify(m.body))), new Set(['{"to":"a"}', '"text"', "null"]));
  assert.equal(got[0].attempt, 1);
  assert.deepEqual(await settle("emails", { acks: got.map((m) => ({ lease_id: m.lease_id })) }), ["ok", "ok", "ok"]);
  assert.deepEqual(await settle("emails", { acks: [{ lease_id: got[0].lease_id }] }), ["lease_lost"]);
  assert.equal((await q.getMessage(null, "emails", got[0].id)).state, "done");
});

test("one lost lease does not undo the others", opts, async () => {
  await q.createQueue(null, { name: "mixed" });
  await send("mixed", { body: 1 }, { body: 2 }, { body: 3 });
  const [a, b, c] = await pull("mixed", 3);
  await settle("mixed", { acks: [{ lease_id: a.lease_id }] });
  assert.deepEqual(await settle("mixed", { acks: [{ lease_id: a.lease_id }, { lease_id: b.lease_id }], rejects: [{ lease_id: c.lease_id, error: "bad address" }] }), ["lease_lost", "ok", "ok"]);
  const dead = await q.getMessage(null, "mixed", c.id);
  assert.deepEqual([dead.state, dead.reason, dead.error, dead.history[0].outcome], ["dead", "rejected", "bad address", "rejected"]);
});

test("a retry waits as long as asked, and the last attempt ends in dead", opts, async () => {
  await q.createQueue(null, { name: "retry", max_attempts: 2 });
  const { messages: [{ id }] } = await send("retry", { body: 1 });
  const [a] = await pull("retry");
  await settle("retry", { retries: [{ lease_id: a.lease_id, delay_seconds: 600, error: "busy" }] });
  const waiting = await q.getMessage(null, "retry", id);
  assert.equal(waiting.state, "scheduled");
  assert.ok(Math.abs(new Date(waiting.available_at) - Date.now() - 600_000) < 5000);
  await due("retry");
  const [b] = await pull("retry");
  assert.equal(b.attempt, 2);
  await settle("retry", { retries: [{ lease_id: b.lease_id, error: "still busy" }] });
  const dead = await q.getMessage(null, "retry", id);
  assert.deepEqual([dead.state, dead.reason, dead.error], ["dead", "attempts_exhausted", "still busy"]);

  assert.equal((await q.redrive(null, "retry", { dry_run: true })).matched, 1);
  assert.deepEqual(await q.redrive(null, "retry", { ids: [id] }), { matched: 1, resent: 1, remaining: 0 });
  for (const last of [false, true]) {
    const [m] = await pull("retry");
    assert.equal(m.id, id);
    await settle("retry", { retries: [{ lease_id: m.lease_id }] });
    await due("retry");
    assert.equal((await q.getMessage(null, "retry", id)).state, last ? "dead" : "waiting");
  }
});

test("idempotency keys", opts, async () => {
  await q.createQueue(null, { name: "once" });
  const all = await Promise.all(Array.from({ length: 30 }, () => send("once", { body: { n: 1, m: 2 }, idempotency_key: "order-1" })));
  assert.equal(all.filter((r) => !r.messages[0].duplicate).length, 1);
  assert.equal(all[0].messages[0].id, schema.messageId("once", "order-1"));
  const mixed = (await send("once", { body: 1, idempotency_key: "x" }, { body: 1, idempotency_key: "x" }, { body: 2, idempotency_key: "x" }, { body: { m: 2, n: 1 }, idempotency_key: "order-1" })).messages;
  assert.deepEqual(mixed.map((m) => m.error?.code ?? m.duplicate), [false, true, "idempotency_conflict", true]);
});

test("the same message from two callers at the same moment is a duplicate, not a conflict", opts, async () => {
  await q.createQueue(null, { name: "race" });
  const a = await pool.connect(), b = await pool.connect();
  const sql = `select duplicate, conflict from truss_queue.send_batch('race', $1)`;
  const message = (body) => [JSON.stringify([{ body, idempotency_key: "same" }])];
  try {
    for (const [body, want] of [[1, { duplicate: true, conflict: false }], [2, { duplicate: true, conflict: true }]]) {
      await pool.query(`delete from ${E}.job where name = 'race'`);
      await a.query("begin");
      assert.deepEqual((await a.query(sql, message(1))).rows, [{ duplicate: false, conflict: false }]);
      const second = b.query(sql, message(body)); // waits for the first caller
      await new Promise((r) => setTimeout(r, 200));
      await a.query("commit");
      assert.deepEqual((await second).rows, [want]);
    }
  } finally { a.release(); b.release(); }
});

test("an old worker cannot finish a message that was deleted and sent again", opts, async () => {
  await q.createQueue(null, { name: "again" });
  const message = { body: 1, idempotency_key: "k" };
  await send("again", message);
  const [old] = await pull("again");
  await pool.query(`delete from ${E}.job where name = 'again'`);
  await send("again", message);
  const [now] = await pull("again");
  assert.equal(now.id, old.id);
  assert.deepEqual(await settle("again", { acks: [{ lease_id: old.lease_id }] }), ["lease_lost"]);
  assert.deepEqual(await settle("again", { acks: [{ lease_id: now.lease_id }] }), ["ok"]);
});

test("a lease that ran out is refused at once, and the message comes back", opts, async () => {
  await q.createQueue(null, { name: "lease", lease_seconds: 10 });
  await send("lease", { body: 1 });
  const [a] = await pull("lease");
  const { results: [kept] } = await q.extendLeases(null, "lease", { lease_ids: [a.lease_id] });
  assert.equal(kept.status, "ok");
  await pool.query(`update ${E}.job set heartbeat_on = now() - interval '11 seconds' where name = 'lease'`);
  assert.deepEqual(await settle("lease", { acks: [{ lease_id: a.lease_id }] }), ["lease_lost"]);
  assert.equal((await q.extendLeases(null, "lease", { lease_ids: [a.lease_id] })).results[0].status, "lease_lost");
  const started = Date.now();
  let b;
  while (!b && Date.now() - started < 20_000) { await due("lease"); [b] = await pull("lease", 1, 1); }
  assert.equal(b.id, a.id);
  assert.equal(b.attempt, 2);
});

test("ordered queues keep the order of a key and block only that key", opts, async () => {
  await q.createQueue(null, { name: "orders", type: "ordered", max_attempts: 1 });
  await assert.rejects(send("orders", { body: 1 }), code("invalid_message"));
  await assert.rejects(send("orders", { body: 1, ordering_key: "a", delay_seconds: 5 }), code("invalid_message"));
  const sent = (await send("orders", { body: "a1", ordering_key: "a" }, { body: "a2", ordering_key: "a" }, { body: "b1", ordering_key: "b" })).messages;
  const first = await pull("orders", 10);
  assert.deepEqual(first.map((m) => m.body).sort(), ["a1", "b1"]);
  await settle("orders", { rejects: [{ lease_id: first.find((m) => m.body === "a1").lease_id }] });
  assert.equal((await pull("orders", 10)).length, 0);
  await engine.sweep(await engine.engineFor(null));
  assert.equal((await q.getQueue(null, "orders")).settings.dead_retention_seconds, null);
  await q.redrive(null, "orders", { ids: [sent[0].id] });
  assert.deepEqual((await pull("orders", 10)).map((m) => m.body), ["a1"]);
  await pool.query(`update ${E}.job set retry_limit = 0 where name = 'orders'`);
  const [{ lease }] = (await pool.query(`select id::text || '.' || retry_count || '.' || (extract(epoch from started_on) * 1000000)::bigint as lease from ${E}.job where id = $1`, [sent[0].id])).rows;
  assert.deepEqual(await settle("orders", { rejects: [{ lease_id: lease }] }), ["ok"]);
  await q.deleteMessage(null, "orders", sent[0].id);
  assert.deepEqual((await pull("orders", 10)).map((m) => m.body), ["a2"]);
});

test("messages nobody takes become dead with a reason, finished ones are removed", opts, async () => {
  await q.createQueue(null, { name: "ttl", message_ttl_seconds: 60, done_retention_seconds: 60 });
  const ids = (await send("ttl", { body: 1 }, { body: 2 })).messages.map((m) => m.id);
  const [done] = await pull("ttl");
  await settle("ttl", { acks: [{ lease_id: done.lease_id }] });
  await pool.query(`update ${E}.job set start_after = now() - interval '2 minutes', completed_on = completed_on - interval '2 minutes' where name = 'ttl'`);
  await engine.sweep(await engine.engineFor(null));
  const left = await q.getMessage(null, "ttl", ids.find((id) => id !== done.id));
  assert.deepEqual([left.state, left.reason], ["dead", "expired"]);
  await assert.rejects(q.getMessage(null, "ttl", done.id), code("message_not_found"));
  assert.equal((await q.getQueue(null, "ttl")).counts.expired_total, 1);
});

test("sending from SQL is the same as the engine's own send, and follows the transaction", opts, async () => {
  await q.createQueue(null, { name: "sql", lease_seconds: 20 });
  const { boss } = await engine.engineFor(null);
  const theirs = await boss.send("sql", { body: { a: 1 } }, { priority: 3 });
  const { rows: [{ id: ours }] } = await pool.query(`select truss_queue.send('sql', '{"a":1}', '{"priority":3}') as id`);
  const row = async (id) => {
    const { id: _, created_on: made, start_after: start, keep_until: keep, ...rest } = (await pool.query(`select * from ${E}.job where id = $1`, [id])).rows[0];
    return { ...rest, wait: start - made, keep: Math.round((keep - start) / 1000) };
  };
  assert.deepEqual(await row(ours), await row(theirs));
  const client = await pool.connect();
  await client.query("begin");
  await client.query(`select truss_queue.send('sql', '1')`);
  await client.query("rollback");
  client.release();
  assert.equal((await pool.query(`select count(*)::int n from ${E}.job where name = 'sql'`)).rows[0].n, 2);
  await assert.rejects(pool.query(`select truss_queue.send('missing', '1')`), (e) => e.code === "TQ404");
  await assert.rejects(pool.query(`select truss_queue.send('sql', '1', '{"wrong":1}')`), (e) => e.code === "TQ400");
});

test("other database roles cannot read or send", opts, async () => {
  const role = `nobody_${Date.now()}`;
  await pool.query(`create role ${role}`);
  const client = await pool.connect();
  try {
    await client.query(`set role ${role}`);
    for (const sql of [`select truss_queue.send('sql', '1')`, `select * from ${E}.job`, `select * from truss_queue.queues`]) {
      await assert.rejects(client.query(sql), (e) => e.code === "42501");
    }
  } finally {
    await client.query("reset role");
    client.release();
    await pool.query(`drop role ${role}`);
  }
});

test("bad input is refused before it reaches the engine", opts, async () => {
  for (const bad of [{ name: "Bad Name" }, { name: "x", lease_seconds: 1 }, { name: "x", lease_seconds: 10.5 }, { name: "x", max_attempts: Infinity }, { name: "x", lease: 30 }, { name: "x", lease_seconds: 60, attempt_limit_seconds: 30 }]) {
    await assert.rejects(q.createQueue(null, bad), code("invalid_request"));
  }
  await assert.rejects(send("sql", {}), code("invalid_request"));
  await assert.rejects(send("sql", { body: "a\u0000b" }), code("invalid_message"));
  await assert.rejects(send("sql", { body: "x".repeat(140_000) }), code("message_too_large"));
  await assert.rejects(send("sql", { body: 1, delay_seconds: NaN }), code("invalid_request"));
  await assert.rejects(settle("sql", { acks: [{ lease_id: "x" }] }), code("invalid_request"));
});

test("pausing, a full queue, purging and deleting", opts, async () => {
  await q.createQueue(null, { name: "limits", max_waiting: 2 });
  await q.updateQueue(null, "limits", { delivery_paused: true });
  await send("limits", { body: 1 }, { body: 2 });
  assert.equal((await pull("limits")).length, 0);
  await pool.query(`update ${E}.queue set queued_count = 2 where name = 'limits'`);
  await assert.rejects(send("limits", { body: 3 }), code("queue_full"));
  await q.updateQueue(null, "limits", { delivery_paused: false, sending_paused: true });
  await assert.rejects(send("limits", { body: 3 }), code("sending_paused"));
  const [m] = await pull("limits");
  await assert.rejects(q.deleteMessage(null, "limits", m.id), code("in_progress"));
  assert.equal((await q.purgeQueue(null, "limits")).removed, 1);
  await q.deleteQueue(null, "limits");
  await assert.rejects(q.getQueue(null, "limits"), code("queue_not_found"));
});

test("a waiting pull gets a message as soon as it is sent", opts, async () => {
  await q.createQueue(null, { name: "wait" });
  const waiting = pull("wait", 1, 10);
  await new Promise((r) => setTimeout(r, 1500));
  const at = Date.now();
  await send("wait", { body: "now" });
  assert.equal((await waiting)[0].body, "now");
  assert.ok(Date.now() - at < 500);
});

test("pages of messages have no gaps", opts, async () => {
  await q.createQueue(null, { name: "pages" });
  await send("pages", ...Array.from({ length: 25 }, (_, i) => ({ body: i })));
  const seen = [];
  let cursor;
  do { const page = await q.listMessages(null, "pages", { limit: "10", cursor }); seen.push(...page.messages.map((m) => m.id)); cursor = page.next_cursor; } while (cursor);
  assert.equal(new Set(seen).size, 25);
  assert.equal(seen.length, 25);
});

test("a restored database holds its messages until the owner decides", opts, async () => {
  await q.createQueue(null, { name: "restored", message_ttl_seconds: 60 });
  await send("restored", { body: 1 });
  await engine.stopEngines();
  await pool.query(`update truss_queue.meta set identity = 'another server'`);
  await pool.query(`update ${E}.job set start_after = now() - interval '90 days', keep_until = now() - interval '60 days' where name = 'restored'`);
  await engine.ensureEngine(null);
  assert.equal((await q.listQueues(null)).on_hold, true);
  await assert.rejects(pull("restored"), code("on_hold"));
  await new Promise((r) => setTimeout(r, 7000));
  assert.equal((await pool.query(`select count(*)::int n from ${E}.job where name = 'restored' and state = 'created'`)).rows[0].n, 1);
  assert.equal(await engine.resumeEngine(null), true);
  assert.equal((await pull("restored"))[0].body, 1);
  assert.equal((await q.listQueues(null)).on_hold, false);
});

test("the oldest wait is counted for the console and the alert", opts, async () => {
  const { sweep, runningEngines } = await import("../../src/lib/queue-engine.js");
  await q.createQueue(null, { name: "slow-worker" });
  const oldest = async () => (await q.listQueues(null)).queues.find((x) => x.name === "slow-worker").counts.oldest_waiting_seconds;
  assert.equal(await oldest(), 0);
  await send("slow-worker", { body: 1 }, { body: 2 }, { body: 3, delay_seconds: 600 });
  await pool.query(`update ${E}.job set start_after = now() - interval '20 minutes' where name = 'slow-worker' and data->>'body' = '1'`);
  assert.ok(Math.abs(await oldest() - 1200) < 5);
  const [engine] = await runningEngines();
  await sweep(engine);
  assert.ok(Math.abs(engine.stats.find((x) => x.name === "slow-worker").oldest - 1200) < 5);
  await q.updateQueue(null, "slow-worker", { delivery_paused: true });
  await sweep(engine);
  assert.equal(engine.stats.find((x) => x.name === "slow-worker").oldest, 0); // a pause is a choice, not a problem
});
