import { test } from "node:test";
import assert from "node:assert/strict";
import { agentConfig } from "../../src/lib/agent-config.js";
import { AREAS, SCOPES, allowedRoutes, decide, fromScopes, hideFields, intersect, parsePermissions, roleCeiling, toScopes } from "../../src/lib/agent-permissions.js";
import { shouldRecordRefusal } from "../../src/lib/agent-access.js";
import { OAuthError, checkRequest, cleanName, isAllowedRedirect, isMetadataUrl, matchesRedirect, readClientMetadata, redirectWith, splitToken } from "../../src/lib/agent-oauth.js";
import { router as clientApi } from "../../src/routes/client-api.js";
import { router as diagnosticsApi } from "../../src/routes/v1-diagnostics.js";
import { router as queuesApi } from "../../src/routes/queues.js";

const OFF = { database: "off", diagnostics: "off", queues: "off", auth: "off", platform: "off" };
const ALL = { database: "write", diagnostics: "write", queues: "write", auth: "write", platform: "write" };
const owner = (permissions, over = {}) => ({ permissions, isAdmin: true, ownsAccount: true, sharedDatabase: false, projectId: "p1", ...over });
const v1Routes = [...clientApi.stack, ...diagnosticsApi.stack, ...queuesApi.stack].filter((l) => l.route?.path.startsWith("/v1/")).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`));

test("sign-in is offered only on https or this computer, with Hydra, and can be switched off", () => {
  const env = { TRUSS_PUBLIC_URL: "https://truss.example.com", HYDRA_PUBLIC_URL: "http://hydra:4444", HYDRA_ADMIN_URL: "http://hydra:4445" };
  assert.deepEqual(agentConfig(env), { issuer: "https://truss.example.com", resource: "https://truss.example.com/mcp" });
  assert.ok(agentConfig({ ...env, TRUSS_PUBLIC_URL: "http://localhost:3000" }));
  for (const over of [{ TRUSS_PUBLIC_URL: "http://truss.example.com" }, { TRUSS_PUBLIC_URL: "https://a.example/truss" }, { TRUSS_PUBLIC_URL: "" }, { HYDRA_ADMIN_URL: "" }, { TRUSS_MCP_OAUTH: "false" }]) {
    assert.equal(agentConfig({ ...env, ...over }), null, JSON.stringify(over));
  }
});

test("a route that is not in the map is refused, whatever the permissions", () => {
  assert.ok(v1Routes.length > 30);
  const allowed = new Set(allowedRoutes(owner(ALL)));
  const refused = v1Routes.filter((r) => !allowed.has(r));
  // A new /v1 route shows up here. Decide which area it belongs to, or that agents never get it.
  assert.deepEqual(refused.sort(), [
    "DELETE /v1/queues/:queue", "DELETE /v1/queues/:queue/push",
    "POST /v1/keys", "POST /v1/keys/:id/rotate", "POST /v1/oauth2/clients",
    "POST /v1/queues/:queue/purge", "POST /v1/queues/:queue/push/rotate-secret", "POST /v1/queues/resume", "PUT /v1/queues/:queue/push",
  ]);
  for (const route of allowed) assert.ok(v1Routes.includes(route), `${route} is in the map but does not exist`);
  assert.ok(decide("GET /v1/something-new", owner(ALL), null).refused);
  assert.ok(decide("GET constructor", owner(ALL), null).refused);
});

test("nothing granted means nothing but the agent's own details", () => {
  assert.deepEqual(allowedRoutes(owner(OFF)), ["GET /v1/agent"]);
});

test("each area opens only its own routes, and read never opens a write", () => {
  for (const area of AREAS) {
    const read = allowedRoutes(owner({ ...OFF, [area]: "read" }));
    assert.ok(read.every((r) => r.startsWith("GET ") || ["POST /v1/sql", "POST /v1/sql/explain"].includes(r)), area);
  }
  const req = (read_only) => ({ body: { sql: "select 1", read_only } });
  const reader = owner({ ...OFF, database: "read" });
  assert.ok(decide("POST /v1/sql", reader, req(true)).rule);
  for (const value of [undefined, false, "true", 1]) assert.equal(decide("POST /v1/sql", reader, req(value)).scope, "database:write");
});

test("server-wide, account-wide and other-project data need more than a permission", () => {
  assert.ok(decide("GET /v1/auth/identities", owner(ALL, { isAdmin: false }), null).refused);
  assert.ok(decide("GET /v1/keys", owner(ALL, { ownsAccount: false }), null).refused);
  assert.ok(decide("GET /v1/db/:table", owner(ALL, { sharedDatabase: true }), null).refused);
  assert.ok(decide("GET /v1/projects/:id", owner(ALL), { params: { id: "p2" } }).refused);
  assert.ok(decide("GET /v1/projects/:id", owner(ALL), { params: { id: "p1" } }).rule);
});

test("permissions are read strictly and only ever get smaller", () => {
  assert.deepEqual(parsePermissions({ database: "read" }), { ...OFF, database: "read" });
  for (const bad of [null, [], "x", { database: "admin" }, { other: "read" }, { database: ["read"] }]) assert.equal(parsePermissions(bad), null);
  assert.deepEqual(fromScopes(toScopes(ALL).join(" ")), ALL);
  assert.deepEqual(fromScopes("openid database:admin databasewrite"), OFF);
  assert.deepEqual(intersect(ALL, roleCeiling("viewer"), { ...OFF, database: "write" }), { ...OFF, database: "read" });
  assert.deepEqual(roleCeiling("stranger"), OFF);
  assert.equal(SCOPES.length, 10);
});

test("only https or this computer can receive a code", () => {
  for (const ok of ["http://localhost:1234/callback", "http://127.0.0.1/cb", "http://[::1]:9/cb", "https://app.example/cb?x=1"]) assert.equal(isAllowedRedirect(ok), true, ok);
  for (const bad of ["http://app.example/cb", "javascript:alert(1)", "cursor://cb", "https://u:p@app.example/", "https://app.example/#x", "//app.example", "", null, "data:text/html,x"]) assert.equal(isAllowedRedirect(bad), false, String(bad));
});

test("redirect addresses match exactly, except the port on this computer", () => {
  assert.equal(matchesRedirect("http://localhost:5000/callback", ["http://localhost/callback"]), true);
  assert.equal(matchesRedirect("https://a.example/cb", ["https://a.example/cb"]), true);
  for (const [asked, registered] of [
    ["http://localhost:5000/other", "http://localhost/callback"], ["http://127.0.0.1:5000/callback", "http://localhost/callback"],
    ["http://localhost:5000/callback?x=1", "http://localhost/callback"], ["https://a.example:444/cb", "https://a.example/cb"],
    ["https://a.example/cb/", "https://a.example/cb"], ["https://a.example.evil/cb", "https://a.example/cb"],
    ["https://localhost:1/callback", "http://localhost/callback"], ["http://localhost:5000/x/../callback", "http://localhost/callback"],
  ]) assert.equal(matchesRedirect(asked, [registered]), false, asked);
});

test("client metadata: names are cleaned, and apps that need a secret are refused", () => {
  assert.equal(cleanName("A\u202eB\n  C\u200b"), "AB C");
  const doc = { client_name: "App", redirect_uris: ["http://localhost/callback"] };
  assert.equal(readClientMetadata(doc).name, "App");
  for (const bad of [{ ...doc, redirect_uris: [] }, { ...doc, redirect_uris: ["http://evil.example/"] }, { ...doc, redirect_uris: "http://localhost/" }]) assert.throws(() => readClientMetadata(bad), OAuthError);
  assert.equal(isMetadataUrl("https://claude.ai/oauth/claude-code-client-metadata"), true);
  for (const bad of ["http://a.example/x", "https://a.example/", "https://a.example/x#y", "abc"]) assert.equal(isMetadataUrl(bad), false, bad);
});

test("a published client document must name its own address and be a public client", async () => {
  const config = { issuer: "https://t.example", resource: "https://t.example/mcp" };
  const good = { client_name: "App", redirect_uris: ["http://localhost/cb"], token_endpoint_auth_method: "none" };
  const ask = (name, doc, over = {}) => {
    const id = `https://app.example/${name}.json`;
    const query = { client_id: id, response_type: "code", redirect_uri: "http://localhost:7/cb", code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: config.resource, state: "s", ...over };
    return checkRequest(query, config, { fetchDocument: async () => ({ status: 200, headers: {}, text: JSON.stringify({ client_id: id, ...doc }) }) });
  };
  assert.equal((await ask("ok", good)).client.name, "App");
  await assert.rejects(ask("other", { ...good, client_id: "https://app.example/ok.json" }), OAuthError);
  await assert.rejects(ask("keyed", { ...good, token_endpoint_auth_method: "private_key_jwt" }), OAuthError);
  for (const over of [{ resource: undefined }, { resource: "https://other.example/mcp" }, { code_challenge: undefined }, { code_challenge_method: "plain" }, { response_type: "token" }, { state: ["a", "b"] }]) {
    await assert.rejects(ask("ok", good, over), OAuthError, JSON.stringify(over));
  }
});

test("answers to the app carry the state and the issuer", () => {
  const url = new URL(redirectWith({ uri: "https://a.example/cb?x=1", state: "s&1" }, { issuer: "https://t.example" }, { code: "c" }));
  assert.deepEqual(Object.fromEntries(url.searchParams), { x: "1", code: "c", state: "s&1", iss: "https://t.example" });
});

test("a code or refresh token names its approval", () => {
  const id = "0ca8617d-4137-41c0-8919-b013895255b6";
  assert.deepEqual(splitToken(`${id}.ory_rt_abc.def`), { grantId: id, token: "ory_rt_abc.def" });
  for (const bad of ["", undefined, "abc.def", id, `${id}.`]) assert.ok(!splitToken(bad), String(bad));
});

test("a refused permission is recorded once per ten minutes", () => {
  assert.equal(shouldRecordRefusal("a1:x", 1_000), true);
  assert.equal(shouldRecordRefusal("a1:x", 2_000), false);
  assert.equal(shouldRecordRefusal("a1:y", 2_000), true);
  assert.equal(shouldRecordRefusal("a1:x", 1_000 + 11 * 60_000), true);
});

test("secrets are hidden at any depth", () => {
  assert.deepEqual(hideFields({ a: [{ secret: 1, b: 2 }], secret: 3 }, ["secret"]), { a: [{ b: 2 }] });
});
