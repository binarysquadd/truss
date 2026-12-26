#!/usr/bin/env node
/**
 * Truss MCP server, hosted Streamable HTTP transport at POST /mcp.
 *
 * The caller authenticates with a Truss service_role key, passed as
 * `Authorization: Bearer truss_sk_...` (or an `apikey` header); each request is scoped to that
 * key. Stateless: one server per request, which is fine because every tool is a stateless proxy.
 *
 * Env: TRUSS_API_URL, MCP_PORT, TRUSS_MCP_READ_ONLY, TRUSS_MCP_TOOLSETS, TRUSS_MCP_MAX_CHARS.
 * A caller can narrow its own connection with ?read_only=true&toolsets=database,diagnostics.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";
import { makeApiClient } from "./api-client.js";
import { envConfig, narrow, VERSION } from "./config.js";

const MAX_BODY_BYTES = 4_000_000;

function bearer(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers["authorization"] || "");
  return match ? match[1].trim() : (req.headers["apikey"] || "").toString() || null;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body is too large."), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { statusCode: 400 });
  }
}

export function createHttpServer({ apiUrl, config }) {
  return http.createServer(async (req, res) => {
    const send = (code, obj, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, version: VERSION });
      if (url.pathname !== "/mcp") return send(404, { error: "Not found. The MCP endpoint is POST /mcp." });
      if (req.method !== "POST") return send(405, { error: "This server is stateless. Use POST /mcp." }, { allow: "POST" });

      const key = bearer(req);
      if (!key) return send(401, { error: "Missing API key. Pass Authorization: Bearer truss_sk_... (a service_role key)." }, { "www-authenticate": "Bearer" });

      let scoped;
      try {
        scoped = narrow(config, { readOnly: url.searchParams.get("read_only"), toolsets: url.searchParams.get("toolsets") });
      } catch (e) {
        return send(400, { error: e.message });
      }
      const body = await readBody(req);

      const server = buildServer(makeApiClient(apiUrl, key), scoped);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!e.statusCode) process.stderr.write(`truss-mcp: ${e.stack || e.message}\n`);
      if (!res.headersSent) send(e.statusCode || 500, { error: e.statusCode ? e.message : "Internal MCP server error." });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiUrl = process.env.TRUSS_API_URL || "http://localhost:8787";
  const port = Number(process.env.MCP_PORT || 8765);
  const config = envConfig();
  const server = createHttpServer({ apiUrl, config });
  server.listen(port, () => {
    process.stderr.write(`truss-mcp ${VERSION} (http): :${port}/mcp, API ${apiUrl}, read-only ${config.readOnly}, toolsets ${config.toolsets.join(",")}\n`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.close(() => process.exit(0)));
}
