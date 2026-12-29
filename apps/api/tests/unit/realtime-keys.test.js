import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  channelSource, channelTenantMap, clientChannels, closeRevokedKeyClients, onNotification, presenceJoin, presenceMap,
  realtimeChannelName, realtimeChannels, realtimeClients, subscribeClient, unsubscribeClient,
} from "../../src/lib/realtime.js";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const ORDERS = realtimeChannelName("public", "orders", ORG_A);
const NOTES = realtimeChannelName("public", "notes", ORG_A);

function client(tenantId, keyType, dbName = "db_a") {
  const ws = {
    readyState: 1, tenantId, got: [], closed: null,
    send(m) { this.got.push(JSON.parse(m)); }, close(code) { this.closed = code; },
    ...(keyType ? { _apiKey: { id: `${keyType}-${tenantId}`, keyType }, _keyDbName: dbName } : {}),
  };
  realtimeClients.add(ws);
  return ws;
}
const change = (channel, type = "INSERT") => onNotification({ channel, payload: JSON.stringify({ type, table: "orders", new: { secret: "s3cret" } }) });
const rows = (ws) => ws.got.filter((m) => m.new);
const last = (ws) => ws.got.at(-1);

beforeEach(() => {
  for (const set of [realtimeClients, realtimeChannels, channelTenantMap, channelSource, presenceMap]) set.clear();
  for (const ch of [ORDERS, NOTES]) {
    realtimeChannels.add(ch);
    channelTenantMap.set(ch, ORG_A);
    channelSource.set(ch, "db_a");
  }
});

test("a public key never receives rows, whatever it asks for", () => {
  const ws = client(ORG_A, "anon");
  subscribeClient(ws, { table: "orders" });
  assert.equal(last(ws).type, "error");
  assert.equal(last(ws).code, "SERVICE_ROLE_REQUIRED");
  ws._channels = new Map([[ORDERS, null]]);
  change(ORDERS);
  assert.equal(rows(ws).length, 0);
  assert.deepEqual(clientChannels(ws), []);
});

test("an unknown kind of key is treated as public", () => {
  const ws = client(ORG_A, "something_new");
  subscribeClient(ws, { table: "orders" });
  change(ORDERS);
  assert.equal(rows(ws).length, 0);
});

test("a service key receives only the tables it subscribed to", () => {
  const ws = client(ORG_A, "service_role");
  change(ORDERS);
  assert.equal(rows(ws).length, 0, "nothing before subscribing");
  subscribeClient(ws, { schema: "public", table: "orders" });
  assert.deepEqual(last(ws), { type: "subscribed", schema: "public", table: "orders", channel: ORDERS, events: ["INSERT", "UPDATE", "DELETE"] });
  change(ORDERS); change(NOTES);
  assert.equal(rows(ws).length, 1);
  unsubscribeClient(ws, { table: "orders" });
  change(ORDERS);
  assert.equal(rows(ws).length, 1);
});

test("a service key can ask for some events only, and mistakes are answered", () => {
  const ws = client(ORG_A, "service_role");
  subscribeClient(ws, { table: "orders", events: ["DELETE"] });
  change(ORDERS); change(ORDERS, "DELETE");
  assert.equal(rows(ws).length, 1);
  subscribeClient(ws, { table: "orders", events: ["*"] });
  change(ORDERS);
  assert.equal(rows(ws).length, 2);
  for (const bad of [{}, { table: "missing" }, { table: "orders", events: ["NOPE"] }, { table: "orders", events: [] }, { table: "orders", filter: "id=eq.1" }, { table: { a: 1 } }]) {
    subscribeClient(ws, bad);
    assert.equal(last(ws).type, "error", JSON.stringify(bad));
  }
});

test("a service key gets nothing from another organization or another database", () => {
  const other = client(ORG_B, "service_role"), elsewhere = client(ORG_A, "service_role", "db_other");
  for (const ws of [other, elsewhere]) {
    subscribeClient(ws, { table: "orders" });
    assert.equal(last(ws).type, "error");
    ws._channels = new Map([[ORDERS, null]]);
    assert.deepEqual(clientChannels(ws), []);
  }
  change(ORDERS);
  assert.equal(rows(other).length + rows(elsewhere).length, 0);
});

test("the console still receives everything in its organization without subscribing", () => {
  const ws = client(ORG_A);
  change(ORDERS); change(NOTES);
  assert.equal(rows(ws).length, 2);
  assert.deepEqual(clientChannels(ws), [ORDERS, NOTES]);
});

test("a key sees presence only in channels it joined, inside its own organization", () => {
  const inside = client(ORG_A, "anon"), outside = client(ORG_A, "anon"), stranger = client(ORG_B, "anon");
  presenceJoin(inside, "lobby", "ann", {});
  presenceJoin(stranger, "lobby", "bob", {});
  presenceJoin(client(ORG_A), "lobby", "cat", {});
  assert.deepEqual(inside.got.filter((m) => m.type === "presence_update").flatMap((m) => m.joins.map((j) => j.user_id)), ["ann", "cat"]);
  assert.equal(outside.got.length, 0);
  assert.deepEqual(last(stranger).users.map((u) => u.user_id), ["bob"]);
});

test("a connection is closed once its key is revoked", async () => {
  const live = client(ORG_A, "service_role"), dead = client(ORG_B, "service_role"), session = client(ORG_B);
  await closeRevokedKeyClients({ query: async () => ({ rows: [{ id: live._apiKey.id }] }) });
  assert.deepEqual([live.closed, dead.closed, session.closed], [null, 1008, null]);
});
