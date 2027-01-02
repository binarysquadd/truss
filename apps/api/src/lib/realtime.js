import pg from "pg";
import crypto from "node:crypto";
import { getPool, getPoolForDatabase, getActiveDatabaseUrl, KRATOS_PUBLIC_URL } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { quoteIdent } from "./helpers.js";
import { Webhook } from "standardwebhooks";
import { fetchPublic } from "./ssrf.js";
import { deleteQueue, makeQueue } from "./queues.js";
import { MAX_MESSAGE_BYTES } from "./queue-schema.js";
import logger from "./logger.js";
import { countWebhook } from "./metrics.js";
import { KEY_OWNER_SHUT_OUT } from "./api-keys.js";

const log = logger.child({ module: "realtime" });

// ─── Realtime state ───

export const realtimeClients = new Set();
export const realtimeChannels = new Set();
export const realtimeEventLog = [];
export const REALTIME_LOG_MAX = 200;

// Maps channel name → tenant_id (null when it has none). A channel missing here is never broadcast.
export const channelTenantMap = new Map();

// Maps channel name → the database its table is in (null = the main one).
export const channelSource = new Map();

// ─── Presence state ───
// presenceMap: presenceKey → Map<userId, { meta, joinedAt, lastSeen, _conns: Set<ws> }>
export const presenceMap = new Map();

// Two organizations may use the same channel name without seeing each other.
export const presenceKey = (tenantId, channel) => JSON.stringify([tenantId ?? null, channel]);

export function presenceJoin(ws, channel, userId, meta) {
  const key = presenceKey(ws.tenantId, channel);
  if (!presenceMap.has(key)) presenceMap.set(key, new Map());
  const ch = presenceMap.get(key);

  const isNew = !ch.has(userId);
  if (isNew) {
    const now = new Date().toISOString();
    ch.set(userId, { meta: meta || {}, joinedAt: now, lastSeen: now, _conns: new Set() });
  }
  ch.get(userId)._conns.add(ws);

  if (!ws._presenceChannels) ws._presenceChannels = new Set();
  if (!ws._presenceUserIds) ws._presenceUserIds = new Map();
  ws._presenceChannels.add(channel);
  ws._presenceUserIds.set(channel, userId);

  if (isNew) {
    const entry = ch.get(userId);
    realtimeBroadcast(
      { type: "presence_update", channel, joins: [{ user_id: userId, meta: entry.meta, joinedAt: entry.joinedAt }], leaves: [] },
      ws.tenantId
    );
  }

  // Send full channel state back to the joining client
  const users = [...ch.entries()].map(([uid, e]) => ({ user_id: uid, meta: e.meta, joinedAt: e.joinedAt, lastSeen: e.lastSeen }));
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: "presence_state", channel, users }));
}

export function presenceLeave(ws, channel) {
  const userId = ws._presenceUserIds?.get(channel);
  if (!userId) return;

  const key = presenceKey(ws.tenantId, channel);
  const ch = presenceMap.get(key);
  if (ch) {
    const entry = ch.get(userId);
    if (entry) {
      entry._conns.delete(ws);
      if (entry._conns.size === 0) {
        ch.delete(userId);
        if (ch.size === 0) presenceMap.delete(key);
        realtimeBroadcast({ type: "presence_update", channel, joins: [], leaves: [userId] }, ws.tenantId);
      }
    }
  }

  ws._presenceChannels?.delete(channel);
  ws._presenceUserIds?.delete(channel);
}

export function presenceDisconnect(ws) {
  if (!ws._presenceChannels) return;
  for (const channel of [...ws._presenceChannels]) presenceLeave(ws, channel);
}

export function presenceHeartbeat(ws) {
  if (!ws._presenceUserIds) return;
  const now = new Date().toISOString();
  for (const [channel, userId] of ws._presenceUserIds) {
    const entry = presenceMap.get(presenceKey(ws.tenantId, channel))?.get(userId);
    if (entry) entry.lastSeen = now;
  }
}

// ─── Webhook state ───

export const webhookTriggers = new Map();

// ─── Helpers ───

// The tenant is part of the name, so two organizations never share a channel for the same table.
// It is hashed because Postgres refuses names over 63 bytes, and refusing one fails the user's write.
export function realtimeChannelName(schema, table, tenantId) {
  const id = JSON.stringify([tenantId ?? null, schema, table]);
  return `truss_rt_${crypto.createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

export function realtimeBroadcast(event, tenantId) {
  const msg = JSON.stringify(event);
  for (const ws of realtimeClients) {
    if (ws.readyState !== 1) continue;
    // Only matching clients (null matches null for admin/dev); undefined matches nobody.
    if (tenantId === undefined || ws.tenantId !== tenantId) continue;
    if (ws._apiKey && !keyMayReceive(ws, event)) continue;
    ws.send(msg);
  }
}

// ─── Connections opened with an API key ───
// The console sees everything in its organization. A key sees what it subscribed to, and only a service_role
// key sees rows: events do not pass row-level security, so a public key could read what a policy hides.

const isPresence = (event) => event.type === "presence_update";

function keyMayReceive(ws, event) {
  if (isPresence(event)) return Boolean(ws._presenceChannels?.has(event.channel));
  if (!mayReadChannel(ws, event.channel) || !ws._channels?.has(event.channel)) return false;
  return ws._channels.get(event.channel).includes(event.type);
}

const mayReadChannel = (ws, channel) =>
  ws._apiKey.keyType === "service_role"
  && ws.tenantId != null
  && channelTenantMap.get(channel) === ws.tenantId
  && channelSource.has(channel)
  && channelSource.get(channel) === ws._keyDbName;

/** Channels to announce to a new connection. */
export function clientChannels(ws) {
  const channels = tenantChannels(ws.tenantId);
  return ws._apiKey ? channels.filter((channel) => mayReadChannel(ws, channel)) : channels;
}

const ROW_EVENTS = ["INSERT", "UPDATE", "DELETE"];
const reply = (ws, message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };

/** Answers {type: "subscribe", schema, table, events}. */
export function subscribeClient(ws, { schema = "public", table, events = ["*"], filter }) {
  const refuse = (error, code) => reply(ws, { type: "error", code, error, schema, table });
  if (typeof table !== "string" || !table || typeof schema !== "string") return refuse("table is required.", "INVALID_SUBSCRIPTION");
  if (filter !== undefined) return refuse("filter is not supported. Filter the events in your code.", "INVALID_SUBSCRIPTION");
  const wanted = Array.isArray(events) && events.includes("*") ? ROW_EVENTS : events;
  if (!Array.isArray(wanted) || !wanted.length || !wanted.every((e) => ROW_EVENTS.includes(e))) {
    return refuse("events must list INSERT, UPDATE, DELETE or *.", "INVALID_SUBSCRIPTION");
  }
  if (ws._apiKey && ws._apiKey.keyType !== "service_role") {
    return refuse("Table changes need a service_role key, because row-level security is not applied to them. Connect from your server and pass on what each user may see.", "SERVICE_ROLE_REQUIRED");
  }
  const channel = realtimeChannelName(schema, table, ws.tenantId);
  if (!clientChannels(ws).includes(channel)) {
    return refuse("Realtime is not on for this table. Turn it on under Realtime in the console.", "NOT_ENABLED");
  }
  ws._channels ??= new Map();
  ws._channels.set(channel, wanted);
  reply(ws, { type: "subscribed", schema, table, channel, events: wanted });
}

/** Answers {type: "unsubscribe", schema, table}. */
export function unsubscribeClient(ws, { schema = "public", table }) {
  ws._channels?.delete(realtimeChannelName(schema, table, ws.tenantId));
  reply(ws, { type: "unsubscribed", schema, table });
}

/** A revoked key must stop receiving rows, also when it was revoked by another API process. */
export async function closeRevokedKeyClients(pool = getPool()) {
  const keyClients = [...realtimeClients].filter((ws) => ws._apiKey);
  if (!keyClients.length || !pool) return;
  const { rows } = await pool.query(
    `SELECT k.id FROM truss_internal.api_keys k WHERE k.id::text = ANY($1) AND NOT k.revoked AND NOT ${KEY_OWNER_SHUT_OUT}`, [keyClients.map((ws) => String(ws._apiKey.id))]
  );
  const valid = new Set(rows.map((r) => r.id));
  for (const ws of keyClients) if (!valid.has(ws._apiKey.id)) ws.close(1008, "API key revoked");
}

/** Close the live connections that a browser session opened. */
export function closeSessionClients(token) {
  for (const ws of realtimeClients) if (ws._sessionToken === token) ws.close(1008, "Signed out");
}

/** The same for sessions that expired, or were ended through another API process. */
export async function closeEndedSessionClients() {
  const tokens = new Set([...realtimeClients].map((ws) => ws._sessionToken).filter(Boolean));
  await Promise.all([...tokens].map(async (token) => {
    const resp = await fetch(`${KRATOS_PUBLIC_URL}/sessions/whoami`, { headers: { "x-session-token": token }, signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (resp?.status === 401) closeSessionClients(token);
  }));
}

// ─── Realtime triggers ───

// Subscriptions and webhooks are recorded in the main database; their tables can live in another one.
const tablePool = (dbName) => (dbName ? getPoolForDatabase(dbName) : getPool());

// pg_notify refuses 8000 bytes or more.
const MAX_PAYLOAD_BYTES = 7900;

/** The trigger function behind subscriptions and webhooks. Whatever goes wrong in it, the write goes through. */
function eventFunctionSql(channel, { base, maxBytes, deliver, options = "" }) {
  return `
    CREATE OR REPLACE FUNCTION truss_internal.${channel}_fn() RETURNS trigger AS $$
    DECLARE
      payload jsonb := jsonb_build_object(${base});
      changed jsonb;
      row_key jsonb;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        changed := to_jsonb(NEW);
        payload := payload || jsonb_build_object('new', changed);
      ELSIF TG_OP = 'DELETE' THEN
        changed := to_jsonb(OLD);
        payload := payload || jsonb_build_object('old', changed);
      ELSE
        changed := to_jsonb(NEW);
        payload := payload || jsonb_build_object('old', to_jsonb(OLD), 'new', changed);
      END IF;
      IF octet_length(payload::text) > ${maxBytes} THEN
        SELECT jsonb_object_agg(a.attname::text, changed -> a.attname::text) INTO row_key
        FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = TG_RELID AND i.indisprimary;
        IF octet_length(row_key::text) > ${maxBytes} - 1000 THEN row_key := NULL; END IF;
        payload := jsonb_build_object(${base}, 'too_large', true, 'key', row_key);
      END IF;
      ${deliver}
      RETURN NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Truss could not send a change event for %.%: %', TG_TABLE_SCHEMA, TG_TABLE_NAME, SQLERRM;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql ${options};
  `;
}

const notifyFunctionSql = (channel) => eventFunctionSql(channel, {
  base: "'schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'type', TG_OP, 'ts', now()", maxBytes: MAX_PAYLOAD_BYTES, deliver: `PERFORM pg_notify('${channel}', payload::text);`,
});

// Runs as the owner, because the person who changes the row may not use queues.
const enqueueFunctionSql = (channel, queue) => eventFunctionSql(channel, {
  base: "'type', TG_OP, 'ts', now()", maxBytes: MAX_MESSAGE_BYTES - 1000, options: "SECURITY DEFINER SET search_path = pg_catalog, pg_temp",
  deliver: `PERFORM truss_queue.send('${queue}', payload);`,
});

export async function createRealtimeTrigger(schema, table, tenantId, dbName = null) {
  const pool = tablePool(dbName);
  const channel = realtimeChannelName(schema, table, tenantId);
  const trigName = `${channel}_trg`;
  const target = `${quoteIdent(schema)}.${quoteIdent(table)}`;

  await pool.query(`CREATE SCHEMA IF NOT EXISTS truss_internal`);
  await pool.query(notifyFunctionSql(channel));
  const { rows } = await pool.query(`SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = $2::regclass`, [trigName, target]);
  if (rows.length) return;
  await pool.query(`
    CREATE TRIGGER ${trigName}
    AFTER INSERT OR UPDATE OR DELETE ON ${target}
    FOR EACH ROW EXECUTE FUNCTION truss_internal.${channel}_fn()
  `);
}

export async function dropRealtimeTrigger(schema, table, tenantId, dbName = null) {
  const pool = tablePool(dbName);
  const channel = realtimeChannelName(schema, table, tenantId);
  const fnName = `truss_internal.${channel}_fn`;
  const trigName = `${channel}_trg`;
  try { await pool.query(`DROP TRIGGER IF EXISTS ${quoteIdent(trigName)} ON ${quoteIdent(schema)}.${quoteIdent(table)}`); } catch { /* */ }
  try { await pool.query(`DROP FUNCTION IF EXISTS ${fnName}() CASCADE`); } catch { /* */ }
}

// ─── Webhook triggers ───

export async function fireWebhook(webhook, eventType, payload, { id = crypto.randomUUID(), attempt = 1 } = {}) {
  const body = JSON.stringify({ event: eventType, table: `${webhook.table_schema}.${webhook.table_name}`, data: payload, timestamp: new Date().toISOString() });
  const headers = { "Content-Type": "application/json", ...(typeof webhook.headers === 'object' ? webhook.headers : {}) };
  if (webhook.secret) {
    const hmac = crypto.createHmac("sha256", webhook.secret).update(body).digest("hex");
    headers["X-Truss-Signature"] = `sha256=${hmac}`;
  }
  // The same id on every attempt, so the receiver can ignore one it already handled.
  const sentAt = new Date();
  Object.assign(headers, { "webhook-id": id, "webhook-timestamp": String(Math.floor(sentAt / 1000)), "Truss-Attempt": String(attempt) });
  if (webhook.secret) headers["webhook-signature"] = new Webhook(webhook.secret, { format: "raw" }).sign(id, sentAt, body);
  const start = Date.now();
  let statusCode = null;
  let responseBody = "";
  let answer = {};
  try {
    const resp = await fetchPublic(webhook.url, { method: "POST", headers, body, maxBytes: 4000, receiver: true });
    answer = { headers: resp.headers };
    statusCode = resp.status;
    responseBody = resp.text;
  } catch (e) {
    responseBody = e.message;
    answer = { error: e };
  }
  const latencyMs = Date.now() - start;
  countWebhook(statusCode >= 200 && statusCode < 300);
  try {
    const pool = getPool();
    if (pool) {
      await pool.query(
        `INSERT INTO truss_internal.webhook_logs (webhook_id, event_type, payload, status_code, response_body, latency_ms) VALUES ($1, $2, $3, $4, $5, $6)`,
        [webhook.id, eventType, payload, statusCode, responseBody, latencyMs]
      );
      if (statusCode && statusCode >= 200 && statusCode < 300) {
        await pool.query(`UPDATE truss_internal.webhooks SET last_fired_at = now(), fail_count = 0 WHERE id = $1`, [webhook.id]);
      } else {
        await pool.query(`UPDATE truss_internal.webhooks SET last_fired_at = now(), fail_count = fail_count + 1 WHERE id = $1`, [webhook.id]);
      }
    }
  } catch { /* logging failure shouldn't crash */ }
  return { statusCode, latencyMs, responseBody, ...answer };
}

const WEBHOOK_EVENTS = ["INSERT", "UPDATE", "DELETE"];
const webhookChannel = (id) => `truss_wh_${id}`.replace(/[^a-z0-9_]/gi, "_").toLowerCase();

export const webhookQueue = (id) => `truss-webhook-${String(id).toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`.slice(0, 63);
export const WEBHOOK_ATTEMPTS = 15;
const WEBHOOK_QUEUE = {
  description: "", lease_seconds: 60, attempt_limit_seconds: 900, max_attempts: WEBHOOK_ATTEMPTS, retry_delay_seconds: 10, retry_delay_max_seconds: 14_400,
  message_ttl_seconds: 14 * 86_400, done_retention_seconds: 3600, dead_retention_seconds: 30 * 86_400, max_waiting: 1_000_000,
};

export async function createWebhookTrigger(webhook) {
  const pool = tablePool(webhook.db_name);
  const channel = webhookChannel(webhook.id);
  const fnName = `truss_internal.${channel}_fn`;
  const trigName = `${channel}_trg`;
  const names = (webhook.events || WEBHOOK_EVENTS).map((e) => String(e).toUpperCase());
  const unknown = names.find((e) => !WEBHOOK_EVENTS.includes(e));
  if (unknown) throw new Error(`Unknown event: ${unknown}`);
  const events = names.join(" OR ");

  await pool.query(`CREATE SCHEMA IF NOT EXISTS truss_internal`);
  const queue = webhookQueue(webhook.id);
  await makeQueue(webhook.db_name, queue, "standard", WEBHOOK_QUEUE, { internal: true, push: { webhook_id: webhook.id } })
    .catch((err) => { if (err.code !== "queue_exists") throw err; });
  await pool.query(enqueueFunctionSql(channel, queue));
  await pool.query(`DROP TRIGGER IF EXISTS ${quoteIdent(trigName)} ON ${quoteIdent(webhook.table_schema)}.${quoteIdent(webhook.table_name)}`);
  await pool.query(`
    CREATE TRIGGER ${quoteIdent(trigName)}
    AFTER ${events} ON ${quoteIdent(webhook.table_schema)}.${quoteIdent(webhook.table_name)}
    FOR EACH ROW EXECUTE FUNCTION ${fnName}()
  `);

  webhookTriggers.set(webhook.id, channel);
  await tellOtherServers();
}

/** Waiting deliveries stay, unless the webhook itself is removed. */
export async function dropWebhookTrigger({ id: webhookId, table_schema: tableSchema, table_name: tableName, db_name: dbName }, { forGood = false } = {}) {
  const pool = tablePool(dbName);
  const channel = webhookChannel(webhookId);
  const fnName = `truss_internal.${channel}_fn`;
  const trigName = `${channel}_trg`;
  try { await pool.query(`DROP TRIGGER IF EXISTS ${quoteIdent(trigName)} ON ${quoteIdent(tableSchema)}.${quoteIdent(tableName)}`); } catch {}
  try { await pool.query(`DROP FUNCTION IF EXISTS ${fnName}() CASCADE`); } catch {}
  if (forGood) await deleteQueue(dbName, webhookQueue(webhookId), { internal: true }).catch((err) => { if (err.code !== "queue_not_found") throw err; });
  webhookTriggers.delete(webhookId);
  await tellOtherServers();
}

// ─── Listeners: one connection per database that has subscriptions ───

const HEARTBEAT_MS = 15_000;
// Changes made while the connection is down are not delivered later, so the first retry comes soon.
const FIRST_RETRY_MS = 500;
const _listeners = new Map(); // Map<dbName or "", { client, channels: Set, delay, timer, connecting }>

/** Channels a client of this tenant may know about. */
export function tenantChannels(tenantId) {
  return [...realtimeChannels].filter((ch) => channelTenantMap.has(ch) && channelTenantMap.get(ch) === tenantId);
}

export function realtimeConnected() {
  return [..._listeners.values()].some((l) => l.client);
}

/** Start receiving a channel from one database. A null dbName means the main one. */
export async function listenOn(dbName, channel) {
  const key = dbName || "";
  if (!_listeners.has(key)) _listeners.set(key, { client: null, channels: new Set(), delay: FIRST_RETRY_MS, timer: null, connecting: null });
  const listener = _listeners.get(key);
  listener.channels.add(channel);
  realtimeChannels.add(channel);
  if (listener.client) await listener.client.query(`LISTEN "${channel}"`);
  else await connectListener(key, listener).catch((err) => scheduleReconnect(key, listener, err));
}

export async function unlistenOn(dbName, channel) {
  realtimeChannels.delete(channel);
  const listener = _listeners.get(dbName || "");
  if (!listener) return;
  listener.channels.delete(channel);
  try { await listener.client?.query(`UNLISTEN "${channel}"`); } catch { /* reconnecting anyway */ }
}

function connectListener(key, listener) {
  listener.connecting ??= openListener(key, listener).finally(() => { listener.connecting = null; });
  return listener.connecting;
}

async function openListener(key, listener) {
  const url = new URL(getActiveDatabaseUrl());
  if (key) url.pathname = `/${key}`;
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  // This connection is silent between events, so only a check shows that the server behind it is gone or was demoted.
  let heartbeat;
  const lost = (err) => {
    clearInterval(heartbeat);
    if (listener.client !== client) return;
    listener.client = null;
    client.end().catch(() => {});
    scheduleReconnect(key, listener, err);
  };
  client.on("error", lost);
  client.on("end", () => lost(new Error("connection closed")));
  client.on("notification", onNotification);
  try {
    await client.connect();
    for (const channel of listener.channels) await client.query(`LISTEN "${channel}"`);
  } catch (err) {
    client.end().catch(() => {});
    throw err;
  }
  listener.client = client;
  listener.delay = FIRST_RETRY_MS;
  heartbeat = setInterval(() => {
    client.query("SELECT pg_is_in_recovery() AS replica").then(({ rows }) => { if (rows[0].replica) lost(new Error("server is now a replica")); }, lost);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  // Anything added while we were connecting
  for (const channel of listener.channels) await client.query(`LISTEN "${channel}"`);
}

function scheduleReconnect(key, listener, err) {
  if (listener.timer) return;
  log.warn({ database: key || "main", err: err?.message, retryMs: listener.delay }, "realtime listener lost, reconnecting");
  listener.timer = setTimeout(() => {
    listener.timer = null;
    connectListener(key, listener).catch((e) => scheduleReconnect(key, listener, e));
  }, listener.delay);
  listener.delay = Math.min(listener.delay * 2, 60_000);
}

export function onNotification(msg) {
  if (msg.channel === REGISTRY_CHANNEL) return void syncRealtime();
  if (channelTenantMap.has(msg.channel)) {
    try {
      const data = JSON.parse(msg.payload);
      const tenantId = channelTenantMap.get(msg.channel);
      const event = { channel: msg.channel, ...data, tenant_id: tenantId, received_at: new Date().toISOString() };
      realtimeEventLog.unshift(event);
      if (realtimeEventLog.length > REALTIME_LOG_MAX) realtimeEventLog.length = REALTIME_LOG_MAX;
      realtimeBroadcast(event, tenantId);
    } catch { /* malformed payload */ }
  }
}

// ─── Several API servers ───
// Each server keeps the active tables and webhooks in memory, so a change made through one is announced to the others.

const REGISTRY_CHANNEL = "truss_registry";

async function tellOtherServers() {
  await getPool().query(`SELECT pg_notify($1, '')`, [REGISTRY_CHANNEL]).catch((err) => log.warn({ err: err.message }, "could not announce a realtime change"));
}

let _syncing = null;
let _syncAgain = false;

/** Listen to exactly the tables and webhooks that are active in the database. */
export function syncRealtime() {
  if (_syncing) { _syncAgain = true; return _syncing; }
  _syncing = readRegistry()
    .catch((err) => log.warn({ err: err.message }, "could not read the realtime tables"))
    .finally(() => {
      _syncing = null;
      if (_syncAgain) { _syncAgain = false; return syncRealtime(); }
    });
  return _syncing;
}

const listenersOf = (channel) => [..._listeners].filter(([, l]) => l.channels.has(channel)).map(([key]) => key);

async function moveListener(channel, dbName) {
  for (const key of listenersOf(channel)) if (key !== (dbName || "")) await unlistenOn(key, channel);
  if (!listenersOf(channel).length) await listenOn(dbName, channel);
}

async function readRegistry() {
  const pool = getPool();
  if (!pool) return;
  // What this server knew before the read. Anything it adds meanwhile is left alone.
  const known = [...channelTenantMap.keys()];
  const knownWebhooks = [...webhookTriggers];
  const { rows } = await pool.query(`SELECT schema_name, table_name, tenant_id, db_name FROM truss_internal.realtime_subscriptions WHERE active = true`);
  const active = new Set();
  for (const row of rows) {
    const channel = realtimeChannelName(row.schema_name, row.table_name, row.tenant_id);
    active.add(channel);
    channelTenantMap.set(channel, row.tenant_id);
    channelSource.set(channel, row.db_name);
    await moveListener(channel, row.db_name);
  }
  for (const channel of known.filter((c) => !active.has(c))) {
    channelTenantMap.delete(channel);
    channelSource.delete(channel);
    for (const key of listenersOf(channel)) await unlistenOn(key, channel);
  }
  const { rows: webhooks } = await pool.query(`SELECT id FROM truss_internal.webhooks WHERE active = true`);
  for (const { id } of webhooks) {
    webhookTriggers.set(id, webhookChannel(id));
  }
  for (const [id] of knownWebhooks.filter(([id]) => !webhooks.some((w) => w.id === id))) {
    webhookTriggers.delete(id);
  }
}

/** Create the trigger, remember the subscription and start listening. */
export async function subscribeTable({ schema, table, tenantId = null, dbName = null }) {
  await createRealtimeTrigger(schema, table, tenantId, dbName);
  await getPool().query(
    `INSERT INTO truss_internal.realtime_subscriptions (schema_name, table_name, active, tenant_id, db_name)
     VALUES ($1, $2, true, $3, $4)
     ON CONFLICT ${tenantId == null
       ? "(schema_name, table_name) WHERE tenant_id IS NULL"
       : "(schema_name, table_name, tenant_id) WHERE tenant_id IS NOT NULL"}
     DO UPDATE SET active = true, db_name = excluded.db_name`,
    [schema, table, tenantId, dbName]
  );
  const channel = realtimeChannelName(schema, table, tenantId);
  channelTenantMap.set(channel, tenantId);
  channelSource.set(channel, dbName);
  await listenOn(dbName, channel);
  await tellOtherServers();
  return channel;
}

export async function unsubscribeTable({ schema, table, tenantId = null }) {
  const { rows } = await getPool().query(
    `UPDATE truss_internal.realtime_subscriptions SET active = false
     WHERE schema_name = $1 AND table_name = $2 AND tenant_id IS NOT DISTINCT FROM $3 RETURNING db_name`,
    [schema, table, tenantId]
  );
  const dbName = rows[0]?.db_name || null;
  await dropRealtimeTrigger(schema, table, tenantId, dbName);
  const channel = realtimeChannelName(schema, table, tenantId);
  channelTenantMap.delete(channel);
  channelSource.delete(channel);
  await unlistenOn(dbName, channel);
  await tellOtherServers();
}

/** Close every listener for good. */
export async function closeRealtimeListeners() {
  for (const listener of _listeners.values()) {
    clearTimeout(listener.timer);
    const { client } = listener;
    listener.client = null;
    await client?.end().catch(() => {});
  }
  _listeners.clear();
}

/** After the tables moved, listen where they are now and forget the old copies. */
export async function followMovedTables(dbName) {
  const pool = getPool();
  const { rows } = await pool.query(
    `UPDATE truss_internal.realtime_subscriptions SET db_name = $1 WHERE db_name IS NULL RETURNING schema_name, table_name, tenant_id, active`, [dbName]
  );
  for (const row of rows.filter((r) => r.active)) {
    const channel = realtimeChannelName(row.schema_name, row.table_name, row.tenant_id);
    await unlistenOn(null, channel);
    channelTenantMap.set(channel, row.tenant_id);
    channelSource.set(channel, dbName);
    await listenOn(dbName, channel);
  }
  const { rows: webhooks } = await pool.query(`UPDATE truss_internal.webhooks SET db_name = $1 WHERE db_name IS NULL RETURNING *`, [dbName]);
  for (const webhook of webhooks.filter((w) => w.active)) {
    await createWebhookTrigger(webhook).catch((err) => log.warn({ webhookId: webhook.id, err: err.message }, "webhook trigger not restored"));
  }
}

/** Up to v0.4.0 a trigger could fail the user's write. Disarm those in one database, then remove them. */
export async function retireOldTriggersIn(dbName) {
  const url = new URL(getActiveDatabaseUrl());
  if (dbName) url.pathname = `/${dbName}`;
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query(
      `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'truss_internal' AND p.proname ~ '^truss_(rt|wh)_' AND p.prosrc LIKE '%left(payload::text, 7900)%'`
    );
    // Replacing the function needs no lock on the table, so writes work again even if the removal has to wait.
    for (const { name } of rows) {
      await client.query(`CREATE OR REPLACE FUNCTION truss_internal.${quoteIdent(name)}() RETURNS trigger AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql`);
    }
    await client.query(`SET lock_timeout = '2s'`);
    for (const { name } of rows) {
      await client.query(`DROP FUNCTION IF EXISTS truss_internal.${quoteIdent(name)}() CASCADE`)
        .catch((err) => log.warn({ database: dbName || "main", name, err: err.message }, "old trigger disarmed but not removed"));
    }
    if (rows.length) log.info({ database: dbName || "main", count: rows.length }, "old triggers retired");
  } catch (err) {
    log.warn({ database: dbName || "main", err: err.message }, "could not check for old triggers");
  } finally {
    await client.end().catch(() => {});
  }
}

async function retireOldTriggers() {
  const { rows } = await getPool().query(
    `SELECT datname FROM pg_database WHERE datallowconn AND datname <> current_database() AND datname IN (
       SELECT db_name FROM truss_internal.tenant_databases WHERE status = 'active'
       UNION SELECT branch_db FROM truss_internal.branches
       UNION SELECT db_name FROM truss_internal.realtime_subscriptions
       UNION SELECT db_name FROM truss_internal.webhooks)`
  );
  await retireOldTriggersIn(null);
  for (const { datname } of rows) await retireOldTriggersIn(datname);
}

export async function bootstrapRealtimeListener() {
  const pool = getPool();
  if (!pool) return;
  try {
    await ensureInternalSchema();
    await retireOldTriggers();
    await listenOn(null, REGISTRY_CHANNEL);
    const { rows } = await pool.query(`SELECT schema_name, table_name, tenant_id, db_name FROM truss_internal.realtime_subscriptions WHERE active = true`);
    for (const row of rows) {
      const channel = realtimeChannelName(row.schema_name, row.table_name, row.tenant_id);
      try { await createRealtimeTrigger(row.schema_name, row.table_name, row.tenant_id, row.db_name); }
      catch (err) { log.warn({ schema: row.schema_name, table: row.table_name, err: err.message }, "realtime trigger not restored"); }
      channelTenantMap.set(channel, row.tenant_id);
      channelSource.set(channel, row.db_name);
      await listenOn(row.db_name, channel);
    }
    const { rows: webhooks } = await pool.query(`SELECT * FROM truss_internal.webhooks WHERE active = true`);
    for (const webhook of webhooks) {
      try { await createWebhookTrigger(webhook); }
      catch (err) { log.warn({ webhookId: webhook.id, err: err.message }, "webhook trigger not restored"); }
    }
    log.info({ subscriptions: rows.length, webhooks: webhooks.length }, "realtime restored");
  } catch (e) {
    log.error({ err: e.message }, "realtime bootstrap error");
  }
}
