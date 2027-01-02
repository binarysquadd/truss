#!/usr/bin/env node
/**
 * Breaks the servers while queues are busy, and proves that no message is lost and ordering holds.
 * It starts its own API servers from this repo. Postgres must be a throwaway one.
 *
 *   DATABASE_URL          an empty throwaway database
 *   CRASH_POSTGRES        a command that kills Postgres and starts it again (empty = only the API is killed)
 *   SECONDS               how long to break things    60
 */
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import crypto from "node:crypto";

const env = process.env, SECONDS = Number(env.SECONDS || 60), PORTS = [18901, 18902];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const encryption = crypto.randomBytes(32).toString("hex");
let ending = false, errors = "";

const servers = new Map();
function start(port) {
  const p = spawn(process.execPath, ["--import", "./src/otel.js", "src/index.js"], {
    cwd: new URL("../../apps/api", import.meta.url), stdio: ["ignore", "ignore", "pipe"],
    env: { ...env, API_PORT: port, NODE_ENV: "development", TRUSS_DEV_MODE: "true", TRUSS_AUTH_REQUIRED: "false", TRUSS_DISABLE_RATE_LIMIT: "true", OTEL_SDK_DISABLED: "true", ENCRYPTION_KEY: encryption, LOG_LEVEL: "error" },
  });
  p.stderr.on("data", (d) => { errors = (errors + d).slice(-4000); });
  servers.set(port, p);
}
const kill = (port, signal) => new Promise((done) => { const p = servers.get(port); if (p.exitCode !== null || p.signalCode) return done(); p.once("exit", done); p.kill(signal); });

const call = async (port, method, path, body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(40_000) });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} ${r.status} ${JSON.stringify(data)}`), { status: r.status });
  return data;
};
async function until(what, fn, seconds) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
  throw new Error(`${what} did not happen in ${seconds}s: ${last?.message} ${errors}`);
}
/** Retries until some server answers, like a good client does. */
async function keepTrying(method, path, body) {
  for (;;) {
    try { return await call(PORTS[Math.floor(Math.random() * 2)], method, path, body, { apikey }); } catch (e) { if (e.status && e.status < 500) throw e; await sleep(200); }
  }
}

let apikey;
start(PORTS[0]);
await until("the first server", () => call(PORTS[0], "GET", "/api/health"), 60);
start(PORTS[1]);
await until("the second server", () => call(PORTS[1], "GET", "/api/health"), 60);
const session = await fetch(`http://127.0.0.1:${PORTS[0]}/api/queues`);
const cookie = session.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
apikey = (await call(PORTS[0], "POST", "/api/keys", { keyType: "service_role", label: "crash" }, { cookie, "x-csrf-token": /truss_csrf=([^;]+)/.exec(cookie)?.[1] ?? "" })).secret;
await keepTrying("POST", "/v1/queues", { name: "jobs", lease_seconds: 10, max_attempts: 50, retry_delay_seconds: 1, retry_delay_max_seconds: 2 });
await keepTrying("POST", "/v1/queues", { name: "steps", type: "ordered", lease_seconds: 10, max_attempts: 50, retry_delay_seconds: 1, retry_delay_max_seconds: 2 });

// Speed first, on servers that nobody breaks.
async function speed(batch, seconds = 6) {
  await keepTrying("POST", "/v1/queues", { name: `speed-${batch}` });
  let sent = 0, done = 0;
  const rate = async (fn) => { const from = Date.now(); let n = 0; await Promise.all(Array.from({ length: 8 }, async (_, i) => { while (Date.now() - from < seconds * 1000) { const more = await fn(PORTS[i % 2]); n += more; } })); return Math.round(n / ((Date.now() - from) / 1000)); };
  const messages = Array.from({ length: batch }, (_, n) => ({ body: { n, text: "x".repeat(200) } }));
  sent = await rate(async (port) => { await call(port, "POST", `/v1/queues/speed-${batch}/messages`, { messages }, { apikey }); return batch; });
  done = await rate(async (port) => { const r = await call(port, "POST", `/v1/queues/speed-${batch}/pull`, { max_messages: batch }, { apikey }); if (r.messages.length) await call(port, "POST", `/v1/queues/speed-${batch}/ack`, { acks: r.messages.map((m) => ({ lease_id: m.lease_id })) }, { apikey }); return r.messages.length; });
  console.log(`speed: ${batch} per call: ${sent}/s sent, ${done}/s pulled and finished`);
}
await speed(1);
await speed(100);

const stored = new Set(), handled = new Map(), keys = new Map(), problems = [];
let next = 0, acked = 0, kills = 0;
const senders = Array.from({ length: 4 }, async (_, worker) => {
  while (!ending) {
    const batch = Array.from({ length: 10 }, () => next++);
    await keepTrying("POST", "/v1/queues/jobs/messages", { messages: batch.map((n) => ({ body: n, idempotency_key: `j${n}` })) });
    for (const n of batch) stored.add(`j${n}`);
    const key = `k${worker}`, from = keys.get(key)?.sent ?? 0;
    await keepTrying("POST", "/v1/queues/steps/messages", { messages: [0, 1, 2].map((i) => ({ body: from + i, ordering_key: key, idempotency_key: `${key}-${from + i}` })) });
    keys.set(key, { ...(keys.get(key) ?? { done: -1 }), sent: from + 3 });
    for (let i = 0; i < 3; i++) stored.add(`${key}-${from + i}`);
    await sleep(40);
  }
});
let drained = false;
const workers = Array.from({ length: 8 }, async (_, i) => {
  const queue = i % 2 ? "steps" : "jobs";
  while (!drained) {
    const { messages } = await keepTrying("POST", `/v1/queues/${queue}/pull`, { max_messages: 10, wait_seconds: 2 });
    for (const m of messages) {
      const name = queue === "jobs" ? `j${m.body}` : `${m.ordering_key}-${m.body}`;
      if (queue === "steps") {
        const k = keys.get(m.ordering_key) ?? { sent: 0, done: -1 };
        if (m.body > k.done + 1) problems.push(`${name} came before ${m.ordering_key}-${k.done + 1}`);
        keys.set(m.ordering_key, Object.assign(k, { done: Math.max(k.done, m.body) }));
      }
      handled.set(name, (handled.get(name) ?? 0) + 1);
    }
    if (messages.length) acked += (await keepTrying("POST", `/v1/queues/${queue}/ack`, { acks: messages.map((m) => ({ lease_id: m.lease_id })) })).results.filter((r) => r.status === "ok").length;
  }
});
// Each part restarts on its own clock, so the two servers are also down together at times.
const breaking = (async () => {
  for (const end = Date.now() + SECONDS * 1000; Date.now() < end;) {
    await sleep(2500 + Math.random() * 2500);
    const port = PORTS[kills % 2];
    await kill(port, kills % 3 ? "SIGKILL" : "SIGTERM");
    start(port);
    kills++;
    if (env.CRASH_POSTGRES && kills % 4 === 0) execSync(env.CRASH_POSTGRES, { stdio: "ignore" });
  }
})();
await breaking;
ending = true;
await Promise.all(senders);
await until("every message to be handled", () => [...stored].every((n) => handled.has(n)), 90);
await until("the queues to be empty", async () => {
  const { queues } = await keepTrying("GET", "/v1/queues");
  return queues.filter((q) => ["jobs", "steps"].includes(q.name)).every((q) => !q.counts.waiting && !q.counts.in_progress && !q.counts.scheduled && !q.counts.dead);
}, 60);
drained = true;
await Promise.all(workers);
for (const port of PORTS) await kill(port, "SIGTERM");

const twice = [...handled.values()].filter((n) => n > 1).length;
console.log(`${stored.size} messages stored, all handled, ${twice} more than once, ${kills} server kills${env.CRASH_POSTGRES ? `, ${Math.floor(kills / 4)} Postgres crashes` : ""}`);
assert.deepEqual(problems.slice(0, 5), [], "ordering broke");
assert.ok(stored.size > 500, "too few messages to prove anything");
process.exit(0);
