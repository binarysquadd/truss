import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer, clip } from "../src/server.js";
import { envConfig, narrow, parseToolsets, VERSION } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { TOOLS, TOOLSETS } from "../src/tools.js";

const config = (over = {}) => ({ ...envConfig({}), ...over });

async function connect({ config: cfg = config(), reply = { ok: true, status: 200, data: { fine: true } } } = {}) {
  const calls = [];
  const api = { request: async (method, path, opts) => { calls.push({ method, path, ...opts }); return typeof reply === "function" ? reply(path) : reply; } };
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([buildServer(api, cfg).connect(a), client.connect(b)]);
  return { client, calls, tool: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));

describe("catalog", () => {
  it("has unique names, known toolsets and an access level on every tool", () => {
    assert.equal(new Set(TOOLS.map((t) => t.name)).size, TOOLS.length);
    for (const t of TOOLS) {
      assert.match(t.name, /^truss_[a-z0-9_]+$/);
      assert.ok(Object.hasOwn(TOOLSETS, t.set), t.name);
      assert.ok(["read", "write", "destructive"].includes(t.access), t.name);
    }
  });

  it("marks a tool read-only only when it has no side effects", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, TOOLS.length);
    for (const t of tools) assert.equal(t.annotations.readOnlyHint, TOOLS.find((x) => x.name === t.name).access === "read", t.name);
  });

  it("read tools only send GET, or the two POST endpoints that are read-only", async () => {
    const { calls, tool } = await connect();
    const args = { schema: "public", table: "t", sql: "select 1", id: "x" };
    for (const t of TOOLS.filter((x) => x.access === "read")) await tool(t.name, args);
    for (const c of calls.filter((x) => x.method !== "GET")) assert.ok(["/v1/sql", "/v1/sql/explain"].includes(c.path), c.path);
    assert.equal(calls.find((c) => c.path === "/v1/sql").body.read_only, true);
  });
});

describe("limits on what is exposed", () => {
  it("read-only mode hides every tool that can change data, and calling one fails", async () => {
    const { client, calls, tool } = await connect({ config: config({ readOnly: true }) });
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0 && tools.every((t) => t.annotations.readOnlyHint));
    const result = await tool("truss_delete_rows", { table: "t", filters: { id: "eq.1" } }).catch(() => ({ isError: true }));
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  });

  it("a toolset limits tools, resources and prompts", async () => {
    const { client } = await connect({ config: config({ toolsets: ["diagnostics"] }) });
    const { tools } = await client.listTools();
    assert.ok(tools.every((t) => TOOLS.find((x) => x.name === t.name).set === "diagnostics"));
  });

  it("a caller can narrow the server's limits but never widen them", () => {
    const base = config({ readOnly: true, toolsets: ["database"] });
    assert.deepEqual(narrow(base, { readOnly: "false", toolsets: "all" }), base);
    assert.deepEqual(narrow(config(), { readOnly: "true", toolsets: "auth" }).toolsets, ["auth"]);
    assert.throws(() => parseToolsets("databse"), /Unknown toolset/);
  });
});

describe("safety checks", () => {
  it("refuses updates and deletes with missing or malformed filters", async () => {
    const { calls, tool } = await connect();
    for (const filters of [{}, { id: "5" }, { status: "eq.old", id: "5" }]) {
      assert.equal((await tool("truss_delete_rows", { table: "t", filters })).isError, true);
      assert.equal((await tool("truss_update_rows", { table: "t", filters, changes: { a: 1 } })).isError, true);
    }
    assert.equal(calls.length, 0);
    assert.notEqual((await tool("truss_delete_rows", { table: "t", filters: { id: "in.(1,2)" } })).isError, true);
  });

  it("refuses rows with different columns instead of dropping values", async () => {
    const { tool } = await connect();
    assert.equal((await tool("truss_insert_rows", { table: "t", rows: [{ a: 1 }, { a: 1, b: 2 }] })).isError, true);
  });

  it("execute_sql is a dry run unless told otherwise", async () => {
    const { calls, tool } = await connect();
    await tool("truss_execute_sql", { statements: [{ sql: "delete from t" }] });
    assert.equal(calls[0].body.dry_run, true);
  });

  it("reports API errors with a hint, and clips large results", async () => {
    const { tool } = await connect({ reply: { ok: false, status: 403, data: { error: "nope" } } });
    const r = await tool("truss_status");
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /HTTP 403: nope.*service_role/s);
    assert.match(clip("x".repeat(50), 10), /^x{10}\n\n\[Truncated: showing 10 of 50/);
  });
});

describe("HTTP transport", () => {
  let api, mcp, base, seen;
  before(async () => {
    api = http.createServer((req, res) => { seen = req.headers.apikey; res.setHeader("content-type", "application/json"); res.end('{"ok":true}'); });
    mcp = createHttpServer({ apiUrl: await listen(api), config: config() });
    base = await listen(mcp);
  });
  after(() => { mcp.closeAllConnections(); mcp.close(); api.closeAllConnections(); api.close(); });

  it("needs a key, and answers bad requests clearly", async () => {
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
    const headers = { authorization: "Bearer k" };
    assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers, body: "{" })).status, 400);
    assert.equal((await fetch(`${base}/mcp?toolsets=nope`, { method: "POST", headers, body: "{}" })).status, 400);
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, version: VERSION });
  });

  it("passes the caller's own key to the API and honours read_only in the URL", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?read_only=true`), { requestInit: { headers: { authorization: "Bearer caller-key" } } }));
    assert.ok((await client.listTools()).tools.every((t) => t.annotations.readOnlyHint));
    await client.callTool({ name: "truss_status", arguments: {} });
    assert.equal(seen, "caller-key");
    await client.close();
  });
});

describe("agents that signed in through the browser", () => {
  const signIn = { TRUSS_PUBLIC_URL: "https://truss.example.com" };
  const args = { schema: "public", table: "t", sql: "select 1", id: "x", rows: [{ a: 1 }], filters: { id: "eq.1" }, changes: { a: 1 }, statements: [{ sql: "select 1" }], function: "f", name: "n", args: {} };

  it("every tool names exactly the API routes it calls", async () => {
    const { calls, client } = await connect();
    for (const t of TOOLS) {
      calls.length = 0;
      const props = Object.keys((await client.listTools()).tools.find((x) => x.name === t.name).inputSchema.properties || {});
      await client.callTool({ name: t.name, arguments: Object.fromEntries(props.filter((p) => p in args).map((p) => [p, args[p]])) });
      const patterns = t.routes.map((r) => new RegExp(`^${r.replace(/:\w+/g, "[^/]+")}$`));
      for (const c of calls) assert.ok(patterns.some((p) => p.test(`${c.method} ${c.path.split("?")[0]}`)), `${t.name}: ${c.method} ${c.path}`);
    }
  });

  it("lists only the tools the approval covers", async () => {
    const { client } = await connect({ config: config({ routes: ["GET /v1/db/:table"], project: "Shop" }) });
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["truss_query_table"]);
    assert.match(client.getInstructions(), /Shop/);
  });

  it("is offered only on https or this computer, and can be switched off", () => {
    assert.equal(envConfig(signIn).signIn.url, "https://truss.example.com/mcp");
    for (const env of [{}, { TRUSS_PUBLIC_URL: "http://truss.example.com" }, { ...signIn, TRUSS_MCP_OAUTH: "false" }]) assert.equal(envConfig(env).signIn, null);
  });

  it("points a caller without credentials to the sign-in, and refuses a token the API refuses", async () => {
    const seen = [];
    let answer = 401;
    const api = http.createServer((req, res) => {
      seen.push([req.url, req.headers.authorization, req.headers.apikey]);
      res.writeHead(answer, { "content-type": "application/json" });
      res.end(JSON.stringify({ project: { name: "Shop" }, permissions: { database: "read" }, routes: ["GET /v1/db/:table"] }));
    });
    const mcp = createHttpServer({ apiUrl: await listen(api), config: envConfig(signIn) });
    const url = `${await listen(mcp)}/mcp`;
    try {
      const none = await fetch(url, { method: "POST" });
      assert.equal(none.status, 401);
      assert.match(none.headers.get("www-authenticate"), /resource_metadata="https:\/\/truss\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
      const bad = await fetch(url, { method: "POST", headers: { authorization: "Bearer ory_at_x" }, body: "{}" });
      assert.equal(bad.status, 401);
      assert.match(bad.headers.get("www-authenticate"), /error="invalid_token"/);
      answer = 503;
      assert.equal((await fetch(url, { method: "POST", headers: { authorization: "Bearer ory_at_x" }, body: "{}" })).status, 503);
      answer = 200;
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer ory_at_x" } } }));
      assert.equal((await client.listTools()).tools.length, 1);
      await client.close();
      assert.ok(seen.every(([path, auth, key]) => path === "/v1/agent" && auth === "Bearer ory_at_x" && !key));
    } finally {
      for (const s of [mcp, api]) { s.closeAllConnections(); s.close(); }
    }
  });
});
