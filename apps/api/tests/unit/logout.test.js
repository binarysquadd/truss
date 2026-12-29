// Signing out must end the session itself, and every live connection it opened.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;
const valid = new Set(["ann", "bob"]);
let kratos, server, realtime, down;

before(async () => {
  const fake = express();
  fake.use(express.json(), (req, res) => {
    if (down) return res.status(503).end();
    if (req.path === "/sessions/whoami") return valid.has(req.headers["x-session-token"]) ? res.json({ identity: { id: "1" } }) : res.status(401).json({});
    if (req.method === "DELETE" && req.path === "/self-service/logout/api") { valid.delete(req.body.session_token); return res.status(204).end(); }
    return res.status(404).end();
  });
  kratos = await listen(fake);
  Object.assign(process.env, { KRATOS_PUBLIC_URL: at(kratos), KRATOS_ADMIN_URL: at(kratos), TRUSS_AUTH_REQUIRED: "true" });
  realtime = await import("../../src/lib/realtime.js");
  const { sessionMiddleware } = await import("../../src/lib/session.js");
  const app = express();
  app.use((await import("../../src/routes/auth.js")).router, sessionMiddleware);
  server = await listen(app);
});
beforeEach(() => { down = false; realtime.realtimeClients.clear(); valid.add("ann").add("bob"); });
after(() => { server.close(); kratos.close(); });

function browser(token) {
  const ws = { readyState: 1, _authMode: "session", _sessionToken: token, closed: null, send() {}, close(code) { this.closed = code; } };
  realtime.realtimeClients.add(ws);
  return ws;
}
const logout = (token) => fetch(`${at(server)}/api/auth/logout`, { method: "POST", headers: { cookie: `truss_session=${token}` } });

test("signing out ends the session and closes only its own connections", async () => {
  const tabs = [browser("ann"), browser("ann")], other = browser("bob");
  assert.equal((await logout("ann")).status, 200);
  assert.equal(valid.has("ann"), false, "the session no longer works");
  assert.deepEqual([...tabs, other].map((ws) => ws.closed), [1008, 1008, null]);
});

test("a session that ended elsewhere loses its connection, and an outage closes nothing", async () => {
  const ann = browser("ann"), bob = browser("bob");
  valid.delete("ann");
  down = true;
  await realtime.closeEndedSessionClients();
  assert.deepEqual([ann.closed, bob.closed], [null, null]);
  down = false;
  await realtime.closeEndedSessionClients();
  assert.deepEqual([ann.closed, bob.closed], [1008, null]);
});

test("a request during a sign-in service outage is told to try again, not to sign in", async () => {
  const ask = () => fetch(`${at(server)}/api/orgs`, { headers: { cookie: "truss_session=gone" } });
  assert.equal((await ask()).status, 401);
  down = true;
  assert.equal((await ask()).status, 503);
});
