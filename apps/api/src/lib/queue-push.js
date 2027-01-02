// Sends messages of push queues to their URL, and webhook events to theirs. One slow receiver never holds up the others.
import { Webhook } from "standardwebhooks";
import { ENGINE_SCHEMA as E, QUEUE_SCHEMA as Q } from "./queue-schema.js";
import { queuePool, runningEngines, wrap } from "./queue-engine.js";
import { onSent, reject, retryLater, settleOne, takeMessages } from "./queues.js";
import { fireWebhook } from "./realtime.js";
import { getPool } from "./state.js";
import { fetchPublic } from "./ssrf.js";
import { decryptValue } from "../routes/connections.js";
import logger from "./logger.js";

const log = logger.child({ module: "queue-push" });
const BUSY_MS = 500;
const IDLE_MS = 5000;
const MAX_IN_FLIGHT = 100;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const DISABLE_AFTER_DAYS = 5;
const WEBHOOK_PUSH = { timeout_seconds: 10, max_in_flight: 5 };

const _inFlight = new Map(); // lease_id -> { engine, queue, done }
const _perQueue = new Map(); // database/queue -> number of open requests
let _timer = null;
let _running = false;
let _tick = null;
let _again = false;

export function startPush() {
  _running = true;
  onSent(tickSoon);
  tickSoon();
}

/** Stop taking messages, give open requests time, then hand the rest back at once. */
export async function stopPush(graceMs = 8000) {
  _running = false;
  clearTimeout(_timer);
  await _tick;
  const open = [..._inFlight.values()].map((f) => f.done);
  let timer;
  await Promise.race([Promise.all(open), new Promise((r) => { timer = setTimeout(r, graceMs); })]);
  clearTimeout(timer);
  await Promise.all([..._inFlight].map(([lease, { engine, queue }]) =>
    settleOne(engine, queue, lease, (client, row) => retryLater(engine, client, queue, row, { delay_seconds: 0, free: true, error: "The server restarted during this attempt." })).catch(() => {})));
}

function tickSoon() {
  if (!_running) return;
  if (_tick) { _again = true; return; }
  clearTimeout(_timer);
  _tick = tick()
    .catch((err) => { log.warn({ err: err.message }, "push check failed, trying again"); return true; })
    .then((busy) => {
      _tick = null;
      if (_again) { _again = false; return void setImmediate(tickSoon); }
      if (_running) _timer = setTimeout(tickSoon, busy ? BUSY_MS : IDLE_MS).unref();
    });
}

// The sort order makes Postgres use an index. Without it, a large backlog in any queue made every check read all messages.
export const due = (state) => `coalesce((select j.start_after <= now() from ${E}.job j where j.name = q.name and j.state = '${state}' and not j.blocked order by j.start_after limit 1), false)`;

async function tick() {
  let busy = false;
  for (const engine of await runningEngines()) {
    if (engine.held || engine.stopped) continue;
    try {
      const { rows } = await queuePool(engine.dbName).query(
        `select q.name, q.push, q.push_failures, q.push_failing_since,
           q.push_disabled_reason is null and e.paused_on is null and coalesce(q.push_resume_at <= now(), true)
             and (${due("created")} or ${due("retry")}) as ready
         from ${Q}.queues q join ${E}.queue e on e.name = q.name where q.push is not null`
      );
      busy ||= rows.length > 0;
      for (const queue of rows.filter((r) => r.ready)) await deliverSome(engine, queue);
    } catch (err) {
      busy = true;
      log.warn({ database: engine.dbName || "main", err: err.message }, "push check failed for one database");
    }
  }
  return busy;
}

async function deliverSome(engine, queue) {
  const push = queue.push.webhook_id ? { ...WEBHOOK_PUSH, ...queue.push } : queue.push;
  const key = `${engine.dbName || ""}/${queue.name}`;
  const open = _perQueue.get(key) ?? 0;
  // A receiver that just failed gets one request at a time until it answers again.
  const room = Math.min((queue.push_failures ? 1 : push.max_in_flight) - open, MAX_IN_FLIGHT - _inFlight.size);
  if (room <= 0) return;
  const messages = await takeMessages(engine, queue.name, room);
  if (!messages.length) return;
  await queuePool(engine.dbName).query(`update ${E}.job set heartbeat_seconds = greatest(heartbeat_seconds, $3) where name = $1 and id = any($2)`,
    [queue.name, messages.map((m) => m.id), push.timeout_seconds + 30]);
  for (const message of messages) {
    _perQueue.set(key, (_perQueue.get(key) ?? 0) + 1);
    const done = deliver(engine, queue, push, message)
      .catch((err) => log.warn({ queue: queue.name, err: err.message }, "a delivery could not be recorded, it will be sent again"))
      .finally(() => {
        _inFlight.delete(message.lease_id);
        const left = _perQueue.get(key) - 1;
        if (left) _perQueue.set(key, left); else _perQueue.delete(key);
        tickSoon();
      });
    _inFlight.set(message.lease_id, { engine, queue: queue.name, done });
  }
}

async function post(queue, push, message) {
  const body = JSON.stringify(message.body);
  const sentAt = new Date();
  const secrets = push.secrets.filter((s) => !s.until || s.until > Date.now()).map((s) => decryptValue(s.value));
  const started = Date.now();
  try {
    const { status, headers, text } = await fetchPublic(push.url, {
      method: "POST", body, timeoutMs: push.timeout_seconds * 1000, maxBytes: 4000, receiver: true,
      headers: {
        "Content-Type": "application/json", "User-Agent": "Truss-Queues",
        "webhook-id": message.id, "webhook-timestamp": String(Math.floor(sentAt / 1000)), "webhook-signature": secrets.map((s) => new Webhook(s).sign(message.id, sentAt, body)).join(" "),
        "Truss-Queue": queue.name, "Truss-Attempt": String(message.attempt), "Truss-Max-Attempts": String(message.max_attempts),
        ...(message.ordering_key ? { "Truss-Ordering-Key": encodeURIComponent(message.ordering_key) } : {}),
      },
    });
    return { statusCode: status, headers, responseBody: text, latencyMs: Date.now() - started };
  } catch (error) {
    return { statusCode: null, error, latencyMs: Date.now() - started };
  }
}

async function deliver(engine, queue, push, message) {
  let result;
  if (push.webhook_id) {
    const { rows: [webhook] } = await getPool().query(`select * from truss_internal.webhooks where id = $1 and active`, [push.webhook_id]);
    if (!webhook) return settleOne(engine, queue.name, message.lease_id, (client, row, db) => engine.boss.complete(queue.name, { id: row.id, retryCount: row.retry_count }, null, { db }));
    result = await fireWebhook(webhook, message.body?.type, message.body, { id: message.id, attempt: message.attempt });
  } else {
    result = await post(queue, push, message);
  }
  return record(engine, queue, push, message, result);
}

/** Seconds from a Retry-After header, as a number or a date. */
export function retryAfterSeconds(value, now = Date.now()) {
  if (!value) return null;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : null;
}

const isTimeout = (error) => error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR";

function describe({ statusCode, error, responseBody }, push) {
  if (isTimeout(error)) return `No answer within ${push.timeout_seconds} seconds.`;
  if (error) return error.message || error.code || "The request failed.";
  if (statusCode >= 300 && statusCode < 400) return `HTTP ${statusCode}: redirects are not followed.`;
  return `HTTP ${statusCode}${responseBody ? `: ${responseBody.slice(0, 500)}` : ""}`;
}

async function record(engine, queue, push, message, result) {
  const { statusCode: status, headers = {}, error, latencyMs } = result;
  const extra = { statusCode: status, durationMs: latencyMs };
  const ok = status >= 200 && status < 300;
  const settle = (fn) => settleOne(engine, queue.name, message.lease_id, fn);
  if (ok) {
    await settle(async (client, row) => {
      await engine.boss.complete(queue.name, { id: row.id, retryCount: row.retry_count }, null, { db: wrap(client) });
      if (!push.webhook_id) await client.query(`insert into ${Q}.attempts (queue, message_id, attempt, outcome, status_code, duration_ms) values ($1, $2, $3, 'done', $4, $5)`, [queue.name, row.id, row.retry_count + 1, status, latencyMs]);
    });
    if (queue.push_failures || queue.push_failing_since) await markHealthy(engine, queue.name);
    return;
  }
  const text = describe(result, push);
  if (status === 410) {
    await settle((client, row) => retryLater(engine, client, queue.name, row, { free: true, error: text, ...extra }));
    await disable(engine, queue.name, "The receiver answered 410 Gone.");
    return;
  }
  if (String(headers["truss-no-retry"]).toLowerCase() === "true") {
    await settle((client, row) => reject(engine, client, queue.name, row, { error: text, ...extra }));
    return;
  }
  const unreachable = Boolean(error) && !isTimeout(error);
  const struggling = unreachable || status === 429 || status === 503;
  const wait = retryAfterSeconds(headers["retry-after"]);
  // While the receiver is down, attempts do not count. The first one does, so one bad message cannot circle forever.
  const free = struggling && queue.push_failures > 0;
  await settle((client, row) => retryLater(engine, client, queue.name, row, { free, error: text, ...extra, ...(wait ? { delay_seconds: wait } : {}) }));
  await markFailing(engine, queue.name, struggling, wait);
}

const markHealthy = (engine, name) => queuePool(engine.dbName).query(
  `update ${Q}.queues set push_failures = 0, push_failing_since = null, push_resume_at = null where name = $1`, [name]);

async function disable(engine, name, reason) {
  await queuePool(engine.dbName).query(`update ${Q}.queues set push_disabled_reason = $2 where name = $1 and push_disabled_reason is null`, [name, reason]);
  log.warn({ queue: name, reason }, "push disabled");
}

/** A struggling receiver is left alone for 5 seconds, then longer each time, up to 10 minutes. */
async function markFailing(engine, name, struggling, wait) {
  const { rows: [q] } = await queuePool(engine.dbName).query(
    `update ${Q}.queues set push_failing_since = coalesce(push_failing_since, now()), push_failures = push_failures + $2::int,
       push_resume_at = case when $2::int = 1 then now() + coalesce($3::int, least(600, 5 * power(2, least(push_failures, 10)))) * interval '1s' else push_resume_at end
     where name = $1 returning push_failing_since < now() - interval '${DISABLE_AFTER_DAYS} days' as too_long`, [name, struggling ? 1 : 0, wait]
  );
  if (q?.too_long) await disable(engine, name, `Every attempt failed for ${DISABLE_AFTER_DAYS} days.`);
}
