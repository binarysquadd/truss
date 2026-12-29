#!/usr/bin/env node
/**
 * Truss MCP server, hosted Streamable HTTP transport at POST /mcp.
 *
 * The caller authenticates in one of two ways, and each request is scoped to that caller:
 *   - a Truss service_role key: `Authorization: Bearer truss_sk_...` (or an `apikey` header)
 *   - a token from the browser sign-in. The API checks it and says what the user allowed. The API
 *     and this server are one protected resource, so passing the token on to the API is intended.
 * Stateless: one server per request, which is fine because every tool is a stateless proxy.
 *
 * Env: TRUSS_API_URL, MCP_PORT, TRUSS_PUBLIC_URL, TRUSS_MCP_OAUTH (false = keys only), TRUSS_MCP_READ_ONLY, TRUSS_MCP_TOOLSETS, TRUSS_MCP_MAX_CHARS.
 * A caller can narrow its own connection with ?read_only=true&toolsets=database,diagnostics.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";
import { makeApiClient } from "./api-client.js";
import { envConfig, narrow, VERSION } from "./config.js";

const MAX_BODY_BYTES = 4_000_000;
const START_SCOPE = "database:read diagnostics:read";

// Every Truss key starts with truss_, so anything else in the header is a sign-in token.
function credentials(req, signIn) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers["authorization"] || "")?.[1].trim();
  if (bearer && signIn && !bearer.startsWith("truss_")) return { token: bearer };
  const apiKey = bearer || (req.headers["apikey"] || "").toString();
  return apiKey ? { apiKey } : null;
}

/** What the user allowed this agent, or null when the token does not count any more. */
async function agentAccess(api) {
  const r = await api.request("GET", "/v1/agent");
  if (r.status === 401) return null;
  if (!r.ok) throw Object.assign(new Error("The sign-in could not be checked. Please try again."), { statusCode: r.status === 429 ? 429 : 503 });
  return r.data;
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

      const { signIn } = config;
      const challenge = (error) => ({ "www-authenticate": signIn ? `Bearer resource_metadata="${signIn.metadata}", scope="${START_SCOPE}"${error ? `, error="${error}"` : ""}` : "Bearer" });
      const caller = credentials(req, signIn);
      if (!caller) {
        const how = signIn ? `Sign in through the browser at ${signIn.url}, or pass` : "Missing API key. Pass";
        return send(401, { error: `${how} Authorization: Bearer truss_sk_... (a service_role key).` }, challenge());
      }

      let scoped;
      try {
        scoped = narrow(config, { readOnly: url.searchParams.get("read_only"), toolsets: url.searchParams.get("toolsets") });
      } catch (e) {
        return send(400, { error: e.message });
      }
      const body = await readBody(req);

      const api = makeApiClient(apiUrl, caller);
      if (caller.token) {
        const access = await agentAccess(api);
        if (!access) return send(401, { error: "This sign-in has expired or was removed. Connect again." }, challenge("invalid_token"));
        scoped = { ...scoped, routes: access.routes, project: access.project.name, readOnly: scoped.readOnly || !Object.values(access.permissions).includes("write") };
      }

      const server = buildServer(api, scoped);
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
