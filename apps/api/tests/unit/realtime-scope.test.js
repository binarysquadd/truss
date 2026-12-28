import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  channelTenantMap, onNotification, presenceJoin, presenceLeave, presenceMap, realtimeBroadcast,
  realtimeChannelName, realtimeChannels, realtimeClients, realtimeEventLog, tenantChannels,
} from "../../src/lib/realtime.js";
import { router } from "../../src/routes/realtime.js";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";

function client(tenantId) {
  const ws = { readyState: 1, tenantId, got: [], send(m) { this.got.push(JSON.parse(m)); } };
  realtimeClients.add(ws);
  return ws;
}
const row = (id) => JSON.stringify({ type: "INSERT", new: { id } });

beforeEach(() => {
  realtimeClients.clear();
  realtimeChannels.clear();
  channelTenantMap.clear();
  presenceMap.clear();
  realtimeEventLog.length = 0;
});

test("a webhook's row data reaches no connected client and no event log", () => {
  const clients = [client(ORG_A), client(ORG_B), client(null)];
  onNotification({ channel: "truss_wh_33333333_3333_4333_8333_333333333333", payload: row(1) });
  assert.deepEqual(clients.map((c) => c.got.length), [0, 0, 0]);
  assert.equal(realtimeEventLog.length, 0);
});

test("a channel with no recorded owner is dropped", () => {
  const clients = [client(ORG_A), client(null)];
  onNotification({ channel: realtimeChannelName("public", "orders", ORG_B), payload: row(1) });
  assert.deepEqual(clients.map((c) => c.got.length), [0, 0]);
  assert.equal(realtimeEventLog.length, 0);
});

test("a subscription's events reach only its own organization", () => {
  const a = client(ORG_A), b = client(ORG_B), none = client(null);
  const channel = realtimeChannelName("public", "orders", ORG_A);
  channelTenantMap.set(channel, ORG_A);
  onNotification({ channel, payload: row(7) });
  assert.equal(a.got[0].new.id, 7);
  assert.equal(b.got.length + none.got.length, 0);
  assert.equal(realtimeEventLog[0].tenant_id, ORG_A);
});

test("a subscription without an organization reaches only clients without one", () => {
  const a = client(ORG_A), none = client(null);
  const channel = realtimeChannelName("public", "orders", null);
  channelTenantMap.set(channel, null);
  onNotification({ channel, payload: row(7) });
  assert.equal(none.got.length, 1);
  assert.equal(a.got.length, 0);
});

test("a broadcast without a tenant goes to nobody", () => {
  const a = client(ORG_A);
  realtimeBroadcast({ type: "x" });
  assert.equal(a.got.length, 0);
});

test("a client is told only about its own organization's channels", () => {
  const mine = realtimeChannelName("public", "orders", ORG_A);
  const theirs = realtimeChannelName("public", "orders", ORG_B);
  for (const ch of [mine, theirs, "truss_wh_x"]) realtimeChannels.add(ch);
  channelTenantMap.set(mine, ORG_A).set(theirs, ORG_B);
  assert.deepEqual(tenantChannels(ORG_A), [mine]);
  assert.deepEqual(tenantChannels(null), []);
});

test("presence in a channel of the same name stays inside each organization", async () => {
  const a = client(ORG_A), b = client(ORG_B);
  presenceJoin(a, "lobby", "alice", { email: "alice@a.test" });
  presenceJoin(b, "lobby", "bob", {});
  assert.deepEqual(b.got.find((m) => m.type === "presence_state").users.map((u) => u.user_id), ["bob"]);

  const app = express();
  app.use((req, _res, next) => { req.tenant = { id: ORG_B }; next(); }, router);
  const server = app.listen(0);
  const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/realtime/presence/lobby`)).json();
  server.close();
  assert.deepEqual(body.users.map((u) => u.user_id), ["bob"]);

  presenceLeave(b, "lobby");
  presenceLeave(a, "lobby");
  assert.equal(presenceMap.size, 0);
});

test("a channel name always fits Postgres, and differs per organization, schema and table", () => {
  const long = "t".repeat(63);
  const names = [["a_b", "c", ORG_A], ["a", "b_c", ORG_A], ["a", "b_c", ORG_B], ["a", "b_c", null], [long, long, ORG_A], [long, long, ORG_B]]
    .map((args) => realtimeChannelName(...args));
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(`${name}_trg`, /^[a-z0-9_]{1,63}$/);
});
