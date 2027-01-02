// Push delivery to good and bad receivers. Needs a real Postgres (TEST_DATABASE_URL).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import pg from "pg";
import { Webhook } from "standardwebhooks";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const database = `push_${Date.now()}`;
const E = "truss_queue_engine";
const got = []; // every request the receiver saw
const answers = {}; // path -> (req, res, n) => void
let admin, engine, q, push, pool, server, base;

const until = async (what, check, seconds = 15) => {
  for (let i = 0; i < seconds * 20; i++) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`${what} did not happen`);
};
const to = (path) => got.filter((r) => r.path === path);

before(async () => {
  if (!URL_) return;
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      got.push({ path: req.url, headers: req.headers, body, at: Date.now() });
      (answers[req.url] ?? ((_q, r) => r.end("ok")))(req, res, to(req.url).length);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.DELIVERY_ALLOWED_HOSTS = `127.0.0.1:${server.address().port},127.0.0.1:1`;
  process.env.ENCRYPTION_KEY ||= "0123456789abcdef0123456789abcdef";
  admin = new pg.Client(URL_);
  await admin.connect();
  await admin.query(`create database ${database}`);
  const url = new URL(URL_);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  pool = (await import("../../src/lib/state.js")).getPool();
  engine = await import("../../src/lib/queue-engine.js");
  q = await import("../../src/lib/queues.js");
  push = await import("../../src/lib/queue-push.js");
  push.startPush();
});

after(async () => {
  if (!URL_) return;
  await push.stopPush(100);
  await engine.stopEngines();
  server.closeAllConnections();
  server.close();
  await pool.end();
  await admin.query(`drop database ${database} with (force)`);
  await admin.end();
});

const make = async (name, path, { settings = {}, pushTo = {} } = {}) => {
  await q.createQueue(null, { name, ...settings });
  return q.setPush(null, name, { url: path.startsWith("http") ? path : base + path, ...pushTo });
};
const send = async (queue, ...bodies) => (await q.sendMessages(null, queue, { messages: bodies.map((body) => ({ body })) })).messages.map((m) => m.id);
const state = async (queue, id) => (await q.getMessage(null, queue, id)).state;
const health = async (queue) => (await q.getQueue(null, queue)).push;
const now = (queue) => pool.query(`update ${E}.job set start_after = now() where name = $1 and state < 'active'`, [queue]);
const open = (queue) => pool.query(`update truss_queue.queues set push_resume_at = null where name = $1`, [queue]);

test("a message arrives signed, and the receiver can check it", opts, async () => {
  const { signing_secret: secret, push: shown } = await make("good", "/good");
  assert.match(secret, /^whsec_/);
  assert.equal(JSON.stringify(shown).includes("whsec_"), false);
  const [id] = await send("good", { order: 1 });
  await until("the message", async () => (await state("good", id)) === "done");
  const [r] = to("/good");
  assert.deepEqual(new Webhook(secret).verify(r.body, r.headers), { order: 1 });
  assert.throws(() => new Webhook(secret).verify('{"order":2}', r.headers));
  assert.deepEqual([r.headers["webhook-id"], r.headers["truss-attempt"], r.headers["truss-queue"]], [id, "1", "good"]);
  await assert.rejects(q.pullMessages(null, "good", {}), (e) => e.code === "push_queue");
});

test("both secrets work for a day after a change", opts, async () => {
  const first = await make("rotate", "/rotate");
  assert.equal((await q.setPush(null, "rotate", { url: `${base}/rotate`, max_in_flight: 2 })).signing_secret, undefined);
  const { signing_secret: second } = await q.rotatePushSecret(null, "rotate");
  await send("rotate", 1);
  const r = await until("the message", () => to("/rotate")[0]);
  for (const secret of [first.signing_secret, second]) assert.equal(new Webhook(secret).verify(r.body, r.headers), 1);
  assert.match((await q.setPush(null, "rotate", { url: `${base}/other` })).signing_secret, /^whsec_/);
});

test("a failed attempt is tried again and recorded, a redirect is not followed", opts, async () => {
  answers["/flaky"] = (_q, res, n) => (n === 1 ? res.writeHead(302, { location: `${base}/stolen` }).end() : res.end("ok"));
  await make("flaky", "/flaky");
  const [id] = await send("flaky", 1);
  await until("the first attempt", async () => (await state("flaky", id)) !== "waiting" && to("/flaky").length === 1);
  await until("the retry to be planned", async () => (await state("flaky", id)) === "scheduled");
  await now("flaky");
  await until("the second attempt", async () => (await state("flaky", id)) === "done");
  assert.equal(to("/stolen").length, 0);
  const { history } = await q.getMessage(null, "flaky", id);
  assert.deepEqual(history.map((h) => [h.attempt, h.outcome, h.status_code]), [[2, "done", 200], [1, "retry", 302]]);
  assert.equal((await health("flaky")).state, "healthy");
});

test("the receiver can refuse a message for good, or turn itself off", opts, async () => {
  answers["/refuse"] = (_q, res) => res.writeHead(422, { "Truss-No-Retry": "true" }).end("bad address");
  await make("refuse", "/refuse");
  const [id] = await send("refuse", 1);
  await until("the message to be dead", async () => (await state("refuse", id)) === "dead");
  const dead = await q.getMessage(null, "refuse", id);
  assert.deepEqual([dead.reason, dead.error], ["rejected", "HTTP 422: bad address"]);
  assert.equal(to("/refuse").length, 1);

  answers["/gone"] = (_q, res) => res.writeHead(410).end();
  await make("gone", "/gone");
  const [kept] = await send("gone", 1);
  await until("the URL to be turned off", async () => (await health("gone")).state === "disabled");
  await now("gone");
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(to("/gone").length, 1);
  answers["/gone"] = (_q, res) => res.end();
  await q.setPush(null, "gone", { url: `${base}/gone` });
  await until("the message after turning it on again", async () => (await state("gone", kept)) === "done");
});

test("while a receiver is overloaded, attempts do not count and Retry-After is followed", opts, async () => {
  answers["/busy"] = (_q, res, n) => (n <= 4 ? res.writeHead(503, { "Retry-After": "120" }).end() : res.end());
  await make("busy", "/busy", { settings: { max_attempts: 2 } });
  const [id] = await send("busy", 1);
  await until("the receiver to be left alone", async () => (await health("busy")).state === "backing_off");
  const { resumes_at: resumes } = await health("busy");
  assert.ok(Math.abs(new Date(resumes) - Date.now() - 120_000) < 5000);
  for (let n = 2; n <= 5; n++) {
    await until("the attempt to be recorded", async () => (await state("busy", id)) === "scheduled" && (await health("busy")).state === "backing_off");
    await now("busy");
    await open("busy");
    await until(`attempt ${n}`, () => to("/busy").length === n);
  }
  await until("the message", async () => (await state("busy", id)) === "done");
  assert.equal((await health("busy")).state, "healthy");
});

test("one bad message cannot circle forever beside good ones", opts, async () => {
  answers["/poison"] = (_q, res) => res.writeHead(503).end();
  await make("poison", "/poison", { settings: { max_attempts: 2 } });
  const [id] = await send("poison", 1);
  for (let n = 1; n <= 2; n++) {
    await until(`attempt ${n}`, () => to("/poison").length === n);
    await until("it to be recorded", async () => ["scheduled", "dead"].includes(await state("poison", id)) && (await health("poison")).state === "backing_off");
    await pool.query(`update truss_queue.queues set push_failures = 0, push_resume_at = null where name = 'poison'`);
    await now("poison");
  }
  await until("the message to be dead", async () => (await state("poison", id)) === "dead");
});

test("a slow receiver holds at most its own share, and others stay fast", opts, async () => {
  let openNow = 0, most = 0;
  answers["/slow"] = (_q, res) => { most = Math.max(most, ++openNow); res.on("close", () => { openNow--; }); };
  await make("slow", "/slow", { pushTo: { timeout_seconds: 3, max_in_flight: 3 } });
  await make("dead-host", "http://127.0.0.1:1/");
  const slow = await send("slow", ...Array.from({ length: 10 }, (_, i) => i));
  await send("dead-host", 1, 2, 3);
  await until("the slow requests", () => openNow === 3);
  const started = Date.now();
  const ids = await send("good", ...Array.from({ length: 20 }, (_, i) => i));
  await until("the good ones", async () => (await Promise.all(ids.map((id) => state("good", id)))).every((s) => s === "done"));
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  await until("the timeout", async () => (await q.getMessage(null, "slow", slow[0])).history.some((h) => h.error === "No answer within 3 seconds."));
  assert.equal(most, 3);
  await q.updateQueue(null, "slow", { delivery_paused: true });
});

test("private addresses are refused when saved", opts, async () => {
  await q.createQueue(null, { name: "private" });
  for (const url of ["http://127.0.0.1:2/", "http://169.254.169.254/", "ftp://example.com", "http://a:b@example.com/"]) {
    await assert.rejects(q.setPush(null, "private", { url }), (e) => e.code === "invalid_url", url);
  }
});

test("a receiver that fails for five days is turned off, its messages stay", opts, async () => {
  answers["/broken"] = (_q, res) => res.writeHead(500).end();
  await make("broken", "/broken");
  const [id] = await send("broken", 1);
  await until("the failure", async () => (await health("broken")).failing_since && (await state("broken", id)) === "scheduled");
  await pool.query(`update truss_queue.queues set push_failing_since = now() - interval '6 days' where name = 'broken'`);
  await now("broken");
  await until("the URL to be turned off", async () => (await health("broken")).state === "disabled");
  assert.equal(await state("broken", id), "scheduled");
});

test("a server that stops hands its open messages back at once", opts, async () => {
  answers["/stop"] = () => {};
  await make("stop", "/stop");
  const [id] = await send("stop", 1);
  await until("the request", () => to("/stop").length === 1);
  await push.stopPush(200);
  const m = await q.getMessage(null, "stop", id);
  assert.equal(m.state, "waiting");
  answers["/stop"] = (_q, res) => res.end();
  push.startPush();
  await until("the message", async () => (await state("stop", id)) === "done");
});

test("Retry-After as seconds, as a date, and as nonsense", async () => {
  const { retryAfterSeconds } = await import("../../src/lib/queue-push.js");
  const at = Date.parse("2027-01-01T00:00:00Z");
  assert.deepEqual(["30", "999999999", "Fri, 01 Jan 2027 00:01:00 GMT", "soon", "0", undefined].map((v) => retryAfterSeconds(v, at)), [30, 86_400, 60, null, null, null]);
});

test("the regular checks stay quick with a large backlog", opts, async () => {
  const pool = (await import("../../src/lib/state.js")).getPool();
  const { createQueue } = await import("../../src/lib/queues.js");
  const { due } = await import("../../src/lib/queue-push.js");
  const { EXPIRED_SQL, OLDEST_SQL } = await import("../../src/lib/queue-engine.js");
  await createQueue(null, { name: "backlog" });
  await pool.query(`select count(*) from truss_queue.send_batch('backlog', (select jsonb_agg(jsonb_build_object('body', n)) from generate_series(1, 30000) n))`);
  await pool.query(`analyze`);
  const expired = EXPIRED_SQL.replaceAll("$1", "'backlog'").replaceAll("$2", "86400");
  for (const sql of [`select ${due("created")} or ${due("retry")} from truss_queue.queues q`, `select ${OLDEST_SQL} from truss_queue.queues q`, expired]) {
    const plan = (await pool.query(`explain ${sql}`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
    assert.doesNotMatch(plan, /Seq Scan on job/, plan);
  }
});
