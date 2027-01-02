// What people do with queues: create, send, pull, finish, retry and resend. Used by the API, the console and push.
import crypto from "node:crypto";
import { z } from "zod";
import { assertReceiverUrl } from "./ssrf.js";
import { encryptValue } from "../routes/connections.js";
import { ENGINE_SCHEMA as E, QUEUE_SCHEMA as Q, MAX_MESSAGE_BYTES } from "./queue-schema.js";
import { dbKey, engineFor, ensureEngine, inTransaction, queuePool, wrap } from "./queue-engine.js";

const DAY = 86_400;
const MAX_CALL_BYTES = 256 * 1024;
const MAX_ERROR_LENGTH = 2000;
const MAX_QUEUES = 500;
// Retention in the engine only removes what our own check missed, so nothing expires unseen.
const ENGINE_GRACE_SECONDS = 7 * DAY;

export class QueueError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

const SQL_ERRORS = { TQ400: 400, TQ404: 404, TQ409: 409, TQ413: 413, TQ429: 429 };
function fromSql(err) {
  const status = SQL_ERRORS[err.code];
  if (!status) return err;
  const [, code, message] = /^(\w+): (.*)$/s.exec(err.message) ?? [null, "invalid_request", err.message];
  return new QueueError(status, code, message);
}

function parse(schema, input) {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const { path, message } = result.error.issues[0];
  throw new QueueError(400, "invalid_request", `${path.length ? `${path.join(".")}: ` : ""}${message}`);
}

// ─── Input ───

const whole = (min, max) => z.number().int().min(min).max(max);
const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "use 1 to 63 lowercase letters, numbers, - or _, starting with a letter or number");
const settings = {
  description: z.string().max(500),
  lease_seconds: whole(10, 3600),
  attempt_limit_seconds: whole(10, 12 * 3600),
  max_attempts: whole(1, 100),
  retry_delay_seconds: whole(1, 3600),
  retry_delay_max_seconds: whole(1, DAY),
  message_ttl_seconds: whole(60, 60 * DAY),
  done_retention_seconds: whole(60, 30 * DAY),
  dead_retention_seconds: whole(DAY, 365 * DAY),
  max_waiting: whole(1, 10_000_000),
};
const DEFAULTS = {
  description: "", lease_seconds: 30, attempt_limit_seconds: 900, max_attempts: 5, retry_delay_seconds: 5, retry_delay_max_seconds: 3600,
  message_ttl_seconds: 14 * DAY, done_retention_seconds: 3 * DAY, dead_retention_seconds: 30 * DAY, max_waiting: 1_000_000,
};
const createSchema = z.strictObject({ name, type: z.enum(["standard", "ordered"]).default("standard"), ...z.object(settings).partial().shape });
const updateSchema = z.strictObject({ ...z.object(settings).partial().shape, delivery_paused: z.boolean().optional(), sending_paused: z.boolean().optional() });

const json = z.unknown().refine((v) => v !== undefined, "is required");
const messageSchema = z.strictObject({
  body: json,
  idempotency_key: z.string().min(1).max(200).optional(),
  ordering_key: z.string().min(1).max(200).optional(),
  delay_seconds: whole(0, 14 * DAY).optional(),
  priority: whole(-100, 100).optional(),
});
const LEASE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(\d{1,9})\.(\d{1,20})$/;
const lease = z.string().regex(LEASE, "is not a lease_id");
const errorText = z.string().max(MAX_ERROR_LENGTH).optional();
const ackSchema = z.strictObject({
  acks: z.array(z.strictObject({ lease_id: lease })).default([]),
  retries: z.array(z.strictObject({ lease_id: lease, delay_seconds: whole(0, 12 * 3600).optional(), error: errorText })).default([]),
  rejects: z.array(z.strictObject({ lease_id: lease, error: errorText })).default([]),
});
const uuid = z.uuid();

// Postgres cannot store this character in JSON.
const hasNul = (text) => text.includes("\\u0000") || text.includes("\u0000");

// ─── Helpers ───

async function needEngine(dbName) {
  const engine = await engineFor(dbName);
  if (!engine) throw new QueueError(404, "queue_not_found", "There are no queues yet.");
  return engine;
}

async function needQueue(dbName, queue, { internal = false } = {}) {
  const engine = await needEngine(dbName);
  const { rows } = await queuePool(dbName).query(`select * from ${Q}.queues where name = $1`, [queue]);
  if (!rows[0] || (rows[0].internal && !internal)) throw new QueueError(404, "queue_not_found", `There is no queue called "${queue}".`);
  return { engine, queue: rows[0] };
}

const engineOptions = (s, kind) => ({
  retryLimit: s.max_attempts - 1, retryDelay: s.retry_delay_seconds, retryBackoff: true, retryDelayMax: s.retry_delay_max_seconds,
  expireInSeconds: s.attempt_limit_seconds, heartbeatSeconds: s.lease_seconds, retentionSeconds: s.message_ttl_seconds + ENGINE_GRACE_SECONDS,
  // A failed message of an ordered queue holds back its key, so it is never removed on its own.
  deleteAfterSeconds: kind === "ordered" ? 0 : s.dead_retention_seconds,
});

const LIST_SQL = `
  select q.*, e.retry_limit + 1 as max_attempts, e.retry_delay, e.retry_delay_max, e.expire_seconds, e.heartbeat_seconds, e.deletion_seconds, e.paused_on,
    e.ready_count, e.deferred_count, e.blocked_count, e.queued_count, e.active_count, e.failed_count, e.ready_oldest_seconds, e.monitor_on,
    e.completed_delta, e.failed_delta, e.created_delta, e.delta_seconds
  from ${Q}.queues q join ${E}.queue e on e.name = q.name`;

const publicPush = (push, q) => push && {
  url: push.url, timeout_seconds: push.timeout_seconds, max_in_flight: push.max_in_flight, signed: true,
  state: q.push_disabled_reason ? "disabled" : q.push_resume_at && new Date(q.push_resume_at) > new Date() ? "backing_off" : q.push_failures ? "recovering" : "healthy",
  disabled_reason: q.push_disabled_reason, failing_since: q.push_failing_since, resumes_at: q.push_resume_at,
};

const view = (q) => ({
  name: q.name, type: q.kind, description: q.description, created_at: q.created_at, updated_at: q.updated_at,
  delivery_paused: Boolean(q.paused_on), sending_paused: q.sending_paused,
  settings: {
    lease_seconds: q.heartbeat_seconds, attempt_limit_seconds: q.expire_seconds, max_attempts: q.max_attempts,
    retry_delay_seconds: q.retry_delay, retry_delay_max_seconds: q.retry_delay_max, message_ttl_seconds: q.message_ttl_seconds,
    done_retention_seconds: q.done_retention_seconds, dead_retention_seconds: q.deletion_seconds || null, max_waiting: q.max_waiting,
  },
  push: publicPush(q.push, q) || null,
  counts: {
    waiting: q.ready_count, scheduled: q.deferred_count, in_progress: q.active_count, dead: q.failed_count,
    oldest_waiting_seconds: q.ready_oldest_seconds ?? 0, expired_total: Number(q.expired_total), counted_at: q.monitor_on,
  },
});

// ─── Queues ───

export async function listQueues(dbName) {
  const engine = await engineFor(dbName);
  if (!engine) return { queues: [], on_hold: false };
  const { rows } = await queuePool(dbName).query(`${LIST_SQL} where not q.internal order by q.name`);
  return { queues: rows.map(view), on_hold: engine.held };
}

export async function getQueue(dbName, queue, options) {
  await needQueue(dbName, queue, options);
  const { rows } = await queuePool(dbName).query(`${LIST_SQL} where q.name = $1`, [queue]);
  return view(rows[0]);
}

export async function createQueue(dbName, input) {
  const { name: queue, type, ...given } = parse(createSchema, input);
  return makeQueue(dbName, queue, type, { ...DEFAULTS, ...given });
}

export async function makeQueue(dbName, queue, type, s, { internal = false, push = null } = {}) {
  checkDelays(s);
  const engine = await ensureEngine(dbName);
  // pg-boss creates the queue in its own statement, so a lock keeps two requests for one name apart.
  const created = await inTransaction(dbName, async (client) => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`${Q}:${queue}`]);
    const { rows } = await client.query(`select 1 from ${Q}.queues where name = $1`, [queue]);
    if (rows.length) return false;
    const { rows: [{ n }] } = await client.query(`select count(*)::int as n from ${Q}.queues where not internal`);
    if (!internal && n >= MAX_QUEUES) throw new QueueError(409, "too_many_queues", `One database can have at most ${MAX_QUEUES} queues.`);
    await engine.boss.createQueue(queue, { policy: type === "ordered" ? "key_strict_fifo" : "standard", ...engineOptions(s, type) });
    await client.query(
      `insert into ${Q}.queues (name, kind, description, internal, max_waiting, message_ttl_seconds, done_retention_seconds, push) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [queue, type, s.description, internal, s.max_waiting, s.message_ttl_seconds, s.done_retention_seconds, push && JSON.stringify(push)]
    );
    return true;
  });
  if (!created) throw new QueueError(409, "queue_exists", `There is already a queue called "${queue}".`);
  return getQueue(dbName, queue, { internal });
}

function checkDelays(s) {
  if (s.retry_delay_max_seconds < s.retry_delay_seconds) throw new QueueError(400, "invalid_request", "retry_delay_max_seconds must not be below retry_delay_seconds.");
  if (s.attempt_limit_seconds < s.lease_seconds) throw new QueueError(400, "invalid_request", "attempt_limit_seconds must not be below lease_seconds.");
}

/** Changed limits apply to messages sent from now on. */
export async function updateQueue(dbName, queue, input) {
  const change = parse(updateSchema, input);
  const { engine } = await needQueue(dbName, queue);
  const now = await getQueue(dbName, queue);
  const s = { ...DEFAULTS, ...now.settings, description: now.description, ...change };
  s.dead_retention_seconds ??= DEFAULTS.dead_retention_seconds;
  if (now.type === "ordered" && change.dead_retention_seconds) throw new QueueError(400, "invalid_request", "An ordered queue keeps its dead messages until you retry or skip them.");
  checkDelays(s);
  await engine.boss.updateQueue(queue, engineOptions(s, now.type));
  await queuePool(dbName).query(
    `update ${Q}.queues set description = $2, max_waiting = $3, message_ttl_seconds = $4, done_retention_seconds = $5, sending_paused = $6, updated_at = now() where name = $1`,
    [queue, s.description, s.max_waiting, s.message_ttl_seconds, s.done_retention_seconds, change.sending_paused ?? now.sending_paused]
  );
  if (change.delivery_paused === true) await engine.boss.pauseQueue(queue);
  if (change.delivery_paused === false) { await engine.boss.resumeQueue(queue); wake(dbName, queue); }
  return getQueue(dbName, queue);
}

export async function deleteQueue(dbName, queue, { internal = false } = {}) {
  const { engine } = await needQueue(dbName, queue, { internal });
  await queuePool(dbName).query(`delete from ${Q}.queues where name = $1`, [queue]);
  await engine.boss.deleteQueue(queue);
}

/** Removes every waiting message. Messages in progress and dead ones stay. */
export async function purgeQueue(dbName, queue) {
  const { engine } = await needQueue(dbName, queue);
  return { removed: await engine.boss.deleteQueuedJobs(queue) };
}

// ─── Sending ───

const _waiting = new Map(); // queue -> Set of functions that wake a long poll
const waitKey = (dbName, queue) => `${dbKey(dbName)}/${queue}`;
let _onSent = () => {};
export const onSent = (fn) => { _onSent = fn; };
export function wake(dbName, queue, push = true) {
  if (push) _onSent();
  for (const run of _waiting.get(waitKey(dbName, queue)) ?? []) run();
}

export async function sendMessages(dbName, queue, input) {
  const { messages } = parse(z.strictObject({ messages: z.array(messageSchema).min(1, "send at least one message").max(100, "send at most 100 messages at a time") }), input);
  const text = JSON.stringify(messages);
  if (Buffer.byteLength(text) > MAX_CALL_BYTES) throw new QueueError(413, "request_too_large", `One call can have at most ${MAX_CALL_BYTES} bytes.`);
  if (hasNul(text)) throw new QueueError(400, "invalid_message", "Messages cannot contain the character U+0000.");
  const big = messages.findIndex((m) => Buffer.byteLength(JSON.stringify(m.body)) > MAX_MESSAGE_BYTES);
  if (big >= 0) throw new QueueError(413, "message_too_large", `messages.${big}: a body can have at most ${MAX_MESSAGE_BYTES} bytes.`);
  const { queue: q } = await needQueue(dbName, queue);
  const { rows } = await retryDeadlock(() => queuePool(dbName).query(`select * from ${Q}.send_batch($1, $2::jsonb)`, [queue, text])).catch((err) => { throw fromSql(err); });
  wake(dbName, queue, Boolean(q.push));
  return {
    messages: rows.map((r) => (r.conflict
      ? { id: r.id, status: "error", error: { code: "idempotency_conflict", message: "This idempotency_key was already used with another body." } }
      : { id: r.id, status: "accepted", duplicate: r.duplicate })),
  };
}

/** Ends every waiting pull at once, when this server stops. */
let _draining = false;
export function endPulls() {
  _draining = true;
  for (const set of _waiting.values()) for (const run of set) run();
}

/** For messages that were taken, but never reached the worker. The attempt does not count. */
export async function giveBack(dbName, queue, messages) {
  const engine = await engineFor(dbName);
  for (const m of messages) await settleOne(engine, queue, m.lease_id, (client, row) => retryLater(engine, client, queue, row, { delay_seconds: 0, free: true, error: "The worker closed the connection before it got this message." }));
  wake(dbName, queue);
}

async function retryDeadlock(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (err) { if (err.code !== "40P01" || i === tries) throw err; }
  }
}

// ─── Receiving ───

const MICROS = `(extract(epoch from started_on) * 1000000)::bigint`;

export async function takeMessages(engine, queue, count) {
  const jobs = await engine.boss.fetch(queue, { batchSize: count, includeMetadata: true, db: wrap(queuePool(engine.dbName)) });
  if (!jobs.length) return [];
  // The exact start time makes a lease unique, also when a message is deleted and sent again with the same key.
  const { rows } = await queuePool(engine.dbName).query(`select id, ${MICROS}::text as started from ${E}.job where name = $1 and id = any($2) order by priority desc, created_on, id`, [queue, jobs.map((j) => j.id)]);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  return rows.map(({ id, started }) => [byId.get(id), started]).map(([j, started]) => ({
    id: j.id, lease_id: `${j.id}.${j.retryCount}.${started}`, body: j.data?.body ?? null, attempt: j.retryCount + 1, max_attempts: j.retryLimit + 1,
    sent_at: j.createdOn, ...(j.singletonKey ? { ordering_key: j.singletonKey } : {}),
    lease_expires_at: new Date(Date.now() + j.heartbeatSeconds * 1000).toISOString(),
    attempt_deadline: new Date(new Date(j.startedOn).getTime() + j.expireInSeconds * 1000).toISOString(),
  }));
}

export async function pullMessages(dbName, queue, input, signal) {
  const { max_messages: max, wait_seconds: wait } = parse(z.strictObject({ max_messages: whole(1, 100).default(1), wait_seconds: whole(0, 20).default(0) }), input);
  const { engine, queue: q } = await needQueue(dbName, queue);
  if (q.push) throw new QueueError(409, "push_queue", "This queue sends its messages to a URL. Remove the URL to pull them.");
  if (engine.held) throw new QueueError(409, "on_hold", "This database was restored. Resume its queues in the console first.");
  const until = Date.now() + wait * 1000;
  for (let pause = 200; ; pause = Math.min(pause * 2, 1000)) {
    const messages = await takeMessages(engine, queue, max);
    const left = until - Date.now();
    if (messages.length || left <= 0 || signal?.aborted || engine.stopped || _draining) return { messages };
    await sleepUntilSent(dbName, queue, Math.min(pause, left), signal);
  }
}

function sleepUntilSent(dbName, queue, ms, signal) {
  const key = waitKey(dbName, queue);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      const set = _waiting.get(key);
      set?.delete(done);
      if (!set?.size) _waiting.delete(key);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    if (!_waiting.has(key)) _waiting.set(key, new Set());
    _waiting.get(key).add(done);
  });
}

const splitLease = (id) => { const [, job, retryCount] = LEASE.exec(id); return { id: job, retryCount: Number(retryCount) }; };

/** Locks the messages whose leases are still valid. Everything after it in the transaction is safe. */
async function lockLeases(client, queue, leases) {
  const { rows } = await client.query(
    `select id, id::text || '.' || retry_count || '.' || ${MICROS} as lease, retry_count, retry_limit from ${E}.job
     where name = $1 and id = any($2::uuid[]) and state = 'active' and coalesce(heartbeat_on + heartbeat_seconds * interval '1s', 'infinity') > now()
     order by id for update`,
    [queue, leases.map((l) => splitLease(l).id)]
  );
  const wanted = new Set(leases);
  return new Map(rows.filter((r) => wanted.has(r.lease)).map((r) => [r.lease, r]));
}

/** Finish, retry or reject messages. Each lease gets its own answer, so one lost lease never undoes the others. */
export async function settleMessages(dbName, queue, input) {
  const { acks, retries, rejects } = parse(ackSchema, input);
  const all = [...acks, ...retries, ...rejects].map((x) => x.lease_id);
  if (!all.length) throw new QueueError(400, "invalid_request", "Give at least one lease_id.");
  if (all.length > 100) throw new QueueError(400, "invalid_request", "Settle at most 100 messages at a time.");
  if (new Set(all).size !== all.length) throw new QueueError(400, "invalid_request", "The same lease_id appears twice.");
  const { engine } = await needQueue(dbName, queue, { internal: true });
  const settled = await retryDeadlock(() => inTransaction(dbName, async (client, db) => {
    const held = await lockLeases(client, queue, all);
    const finished = acks.filter((x) => held.has(x.lease_id)).map((x) => splitLease(x.lease_id));
    if (finished.length) await engine.boss.complete(queue, finished, null, { db });
    for (const x of retries) if (held.has(x.lease_id)) await retryLater(engine, client, queue, held.get(x.lease_id), x);
    for (const x of rejects) if (held.has(x.lease_id)) await reject(engine, client, queue, held.get(x.lease_id), x);
    return held;
  }));
  if (retries.length || acks.length) wake(dbName, queue);
  return { results: all.map((id) => ({ lease_id: id, status: settled.has(id) ? "ok" : "lease_lost" })) };
}

const note = (client, queue, row, outcome, { error = null, statusCode = null, durationMs = null } = {}) => client.query(
  `insert into ${Q}.attempts (queue, message_id, attempt, outcome, error, status_code, duration_ms) values ($1, $2, $3, $4, $5, $6, $7)`,
  [queue, row.id, row.retry_count + 1, outcome, error?.slice(0, MAX_ERROR_LENGTH).replaceAll("\u0000", "") ?? null, statusCode, durationMs]
);

/** free: the attempt does not count, because the receiver never got the message. */
export async function retryLater(engine, client, queue, row, { delay_seconds: delay, error = null, free = false, ...extra }) {
  const db = wrap(client);
  if (free) await client.query(`update ${E}.job set retry_limit = retry_limit + 1 where name = $1 and id = $2`, [queue, row.id]);
  const last = !free && row.retry_count >= row.retry_limit;
  await engine.boss.fail(queue, { id: row.id, retryCount: row.retry_count }, { reason: "attempts_exhausted", error }, { db });
  if (!last && delay !== undefined) await engine.boss.update(queue, undefined, { id: row.id, startAfter: delay, db });
  await note(client, queue, row, last ? "dead" : "retry", { error, ...extra });
}

export async function reject(engine, client, queue, row, { error = null, ...extra }) {
  await client.query(`update ${E}.job set retry_limit = 0 where name = $1 and id = $2`, [queue, row.id]);
  await engine.boss.fail(queue, { id: row.id, retryCount: row.retry_count }, { reason: "rejected", error }, { db: wrap(client) });
  await note(client, queue, row, "rejected", { error, ...extra });
}

/** Settles one pushed message, if this server still holds it. */
export async function settleOne(engine, queue, leaseId, fn) {
  return retryDeadlock(() => inTransaction(engine.dbName, async (client, db) => {
    const row = (await lockLeases(client, queue, [leaseId])).get(leaseId);
    if (!row) return false;
    await fn(client, row, db);
    return true;
  }));
}

export async function extendLeases(dbName, queue, input) {
  const { lease_ids: ids } = parse(z.strictObject({ lease_ids: z.array(lease).min(1).max(100) }), input);
  const { engine, queue: q } = await needQueue(dbName, queue, { internal: true });
  return inTransaction(dbName, async (client, db) => {
    const held = await lockLeases(client, q.name, ids);
    if (held.size) await engine.boss.touch(queue, [...held.keys()].map(splitLease), { db });
    const { rows } = await client.query(`select id, heartbeat_on + heartbeat_seconds * interval '1s' as until from ${E}.job where name = $1 and id = any($2)`, [queue, [...held.values()].map((r) => r.id)]);
    const until = new Map(rows.map((r) => [r.id, r.until]));
    return { results: ids.map((id) => (held.has(id) ? { lease_id: id, status: "ok", lease_expires_at: until.get(held.get(id).id) } : { lease_id: id, status: "lease_lost" })) };
  });
}

// ─── Looking at messages ───

const STATES = {
  waiting: `state < 'active' and start_after <= now()`, scheduled: `state < 'active' and start_after > now()`,
  in_progress: `state = 'active'`, done: `state = 'completed'`, dead: `state = 'failed'`,
};
const stateOf = (r) => (r.state === "active" ? "in_progress" : r.state === "completed" ? "done" : r.state === "failed" ? "dead" : new Date(r.start_after) > new Date() ? "scheduled" : "waiting");

function reasonOf(r) {
  if (r.state !== "failed") return {};
  const out = r.output?.value ?? r.output ?? {};
  if (/timed out|heartbeat timeout/.test(out.message ?? "")) return { reason: "timed_out", error: "The worker did not finish or extend its lease in time." };
  return { reason: out.reason ?? "attempts_exhausted", error: out.error ?? out.message ?? null };
}

const MESSAGE_COLUMNS = `id, state, data, priority, retry_count, retry_limit, singleton_key, start_after, started_on, created_on, completed_on, output,
  heartbeat_on + heartbeat_seconds * interval '1s' as lease_until, started_on + expire_seconds * interval '1s' as deadline`;

const messageView = (r, withBody) => ({
  id: r.id, state: stateOf(r), attempts: r.started_on ? r.retry_count + 1 : 0, max_attempts: r.retry_limit + 1, priority: r.priority,
  ordering_key: r.singleton_key, sent_at: r.created_on, available_at: r.start_after, started_at: r.started_on, finished_at: r.completed_on,
  ...(r.state === "active" ? { lease_expires_at: r.lease_until, attempt_deadline: r.deadline } : {}),
  ...reasonOf(r),
  ...(withBody ? { body: r.data?.body ?? null } : { preview: JSON.stringify(r.data?.body ?? null).slice(0, 200) }),
});

export async function listMessages(dbName, queue, query) {
  const input = parse(z.object({
    state: z.enum(Object.keys(STATES)).default("waiting"), limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(200).optional(), ordering_key: z.string().max(200).optional(),
  }), query);
  await needQueue(dbName, queue);
  const values = [queue, input.limit + 1];
  let where = `name = $1 and ${STATES[input.state]}`;
  if (input.ordering_key) { values.push(input.ordering_key); where += ` and singleton_key = $${values.length}`; }
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString().split("|");
    if (!/^\d+$/.test(at) || !uuid.safeParse(id).success) throw new QueueError(400, "invalid_request", "cursor is not valid.");
    values.push(at, id);
    where += ` and (created_on, id) < (to_timestamp(0) + $${values.length - 1}::bigint * interval '1 microsecond', $${values.length}::uuid)`;
  }
  const { rows } = await queuePool(dbName).query(
    `select ${MESSAGE_COLUMNS}, (extract(epoch from created_on) * 1000000)::bigint::text as at from ${E}.job where ${where} order by created_on desc, id desc limit $2`, values
  );
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return { messages: page.map((r) => messageView(r, false)), next_cursor: rows.length > input.limit ? Buffer.from(`${last.at}|${last.id}`).toString("base64url") : null };
}

const needId = (id) => { if (!uuid.safeParse(id).success) throw new QueueError(404, "message_not_found", "There is no such message."); };

export async function getMessage(dbName, queue, id) {
  needId(id);
  await needQueue(dbName, queue);
  const pool = queuePool(dbName);
  const { rows } = await pool.query(`select ${MESSAGE_COLUMNS} from ${E}.job where name = $1 and id = $2`, [queue, id]);
  if (!rows[0]) throw new QueueError(404, "message_not_found", "There is no such message. It may be past its retention.");
  const { rows: history } = await pool.query(
    `select attempt, outcome, error, status_code, duration_ms, created_at from ${Q}.attempts where queue = $1 and message_id = $2 order by id desc limit 50`, [queue, id]
  );
  return { ...messageView(rows[0], true), history };
}

/** Also how you skip a dead message that holds back its ordering key. */
export async function deleteMessage(dbName, queue, id) {
  needId(id);
  await needQueue(dbName, queue);
  const { rows } = await queuePool(dbName).query(
    `with found as (select id, state from ${E}.job where name = $1 and id = $2 for update), gone as (
       delete from ${E}.job j using found f where j.name = $1 and j.id = f.id and f.state <> 'active' returning 1)
     select (select state::text from found) as state, (select count(*)::int from gone) as gone`, [queue, id]
  );
  if (!rows[0].state) throw new QueueError(404, "message_not_found", "There is no such message.");
  if (!rows[0].gone) throw new QueueError(409, "in_progress", "A worker has this message. Wait until it finishes.");
  wake(dbName, queue);
}

/** Sends dead messages again, with the same id and a full set of attempts. Works in batches, so a caller can show progress and stop. */
export async function redrive(dbName, queue, input) {
  const { ids, reason, dry_run: dryRun, limit } = parse(z.strictObject({
    ids: z.array(uuid).min(1).max(1000).optional(), reason: z.enum(["attempts_exhausted", "rejected", "expired", "timed_out"]).optional(),
    dry_run: z.boolean().default(false), limit: whole(1, 1000).default(1000),
  }), input);
  const { engine } = await needQueue(dbName, queue);
  const values = [queue];
  let where = `name = $1 and state = 'failed'`;
  if (ids) { values.push(ids); where += ` and id = any($${values.length}::uuid[])`; }
  if (reason === "timed_out") where += ` and coalesce(output->'value'->>'message', output->>'message') ~ 'timed out|heartbeat timeout'`;
  else if (reason) { values.push(reason); where += ` and output->>'reason' = $${values.length}`; }
  const count = async (client) => (await client.query(`select count(*)::int as n from ${E}.job where ${where}`, values)).rows[0].n;
  if (dryRun) return { matched: await count(queuePool(dbName)), resent: 0, remaining: await count(queuePool(dbName)) };
  const result = await inTransaction(dbName, async (client, db) => {
    const { rows } = await client.query(`select id from ${E}.job where ${where} order by created_on, id limit ${limit} for update skip locked`, values);
    const picked = rows.map((r) => r.id);
    if (picked.length) {
      await engine.boss.retry(queue, picked, { db });
      await client.query(
        `update ${E}.job j set retry_limit = j.retry_count + e.retry_limit + 1, start_after = now(), keep_until = now() + e.retention_seconds * interval '1s'
         from ${E}.queue e where e.name = j.name and j.name = $1 and j.id = any($2) and j.state = 'retry'`, [queue, picked]
      );
    }
    const remaining = await count(client);
    return { matched: picked.length + remaining, resent: picked.length, remaining };
  });
  wake(dbName, queue);
  return result;
}

// ─── Sending messages to a URL ───

const pushSchema = z.strictObject({ url: z.string().min(1).max(2000), timeout_seconds: whole(1, 30).default(15), max_in_flight: whole(1, 50).default(5) });
const newSecret = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;
const SECRET_OVERLAP_MS = DAY * 1000;

const savePush = (dbName, queue, push) => queuePool(dbName).query(
  `update ${Q}.queues set push = $2, push_failures = 0, push_failing_since = null, push_resume_at = null, push_disabled_reason = null, updated_at = now() where name = $1`,
  [queue, push && JSON.stringify(push)]
);

/** Sets the URL. The signing secret is shown only when it is new. Saving again also turns a disabled URL back on. */
export async function setPush(dbName, queue, input) {
  const given = parse(pushSchema, input);
  const { queue: q } = await needQueue(dbName, queue);
  await assertReceiverUrl(given.url).catch((err) => { throw new QueueError(400, "invalid_url", `url: ${err.message}`); });
  // A stored secret only stays with the address it was made for.
  const secret = q.push?.url === given.url ? null : newSecret();
  await savePush(dbName, queue, { ...given, secrets: secret ? [{ value: encryptValue(secret) }] : q.push.secrets });
  _onSent();
  return { ...(await getQueue(dbName, queue)), ...(secret ? { signing_secret: secret } : {}) };
}

/** Both secrets sign for one day, so receivers can change over without losing a message. */
export async function rotatePushSecret(dbName, queue) {
  const { queue: q } = await needQueue(dbName, queue);
  if (!q.push) throw new QueueError(409, "not_a_push_queue", "This queue has no URL.");
  const secret = newSecret();
  const secrets = [{ value: encryptValue(secret) }, { value: q.push.secrets[0].value, until: Date.now() + SECRET_OVERLAP_MS }];
  await queuePool(dbName).query(`update ${Q}.queues set push = jsonb_set(push, '{secrets}', $2::jsonb), updated_at = now() where name = $1`, [queue, JSON.stringify(secrets)]);
  return { signing_secret: secret, old_secret_valid_until: new Date(Date.now() + SECRET_OVERLAP_MS).toISOString() };
}

export async function removePush(dbName, queue) {
  await needQueue(dbName, queue);
  await savePush(dbName, queue, null);
  return getQueue(dbName, queue);
}
