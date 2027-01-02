/**
 * What this server exposes. The operator's environment sets the ceiling; a caller can only
 * narrow it further for its own connection, never widen it.
 */
import { readFileSync } from "node:fs";
import { TOOLS, TOOLSETS } from "./tools.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const isTrue = (value) => /^(1|true|yes|on)$/i.test(String(value ?? "").trim());

export function parseToolsets(value) {
  const names = String(value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (names.length === 0 || names.includes("all")) return Object.keys(TOOLSETS);
  const unknown = names.filter((n) => !Object.hasOwn(TOOLSETS, n));
  if (unknown.length) throw new Error(`Unknown toolset: ${unknown.join(", ")}. Available: ${Object.keys(TOOLSETS).join(", ")}.`);
  return [...new Set(names)];
}

/** Where a client without credentials is sent to sign in. Null when only API keys are accepted. */
export function signInConfig(env) {
  if (/^(0|false|no|off)$/i.test((env.TRUSS_MCP_OAUTH || "").trim())) return null;
  let url;
  try { url = new URL(env.TRUSS_PUBLIC_URL); } catch { return null; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.pathname !== "/" || !(url.protocol === "https:" || (url.protocol === "http:" && local))) return null;
  return { url: `${url.origin}/mcp`, metadata: `${url.origin}/.well-known/oauth-protected-resource/mcp` };
}

export function envConfig(env = process.env) {
  const maxChars = Number(env.TRUSS_MCP_MAX_CHARS || 60_000);
  if (!Number.isInteger(maxChars) || maxChars < 1000) throw new Error("TRUSS_MCP_MAX_CHARS must be a whole number of at least 1000.");
  return { signIn: signInConfig(env), readOnly: isTrue(env.TRUSS_MCP_READ_ONLY), toolsets: parseToolsets(env.TRUSS_MCP_TOOLSETS), maxChars };
}

export function narrow(base, { readOnly, toolsets } = {}) {
  const wanted = toolsets ? parseToolsets(toolsets) : base.toolsets;
  return { ...base, readOnly: base.readOnly || isTrue(readOnly), toolsets: base.toolsets.filter((t) => wanted.includes(t)) };
}

/** `routes` is set for agents that signed in through the browser: what their approval covers. */
export function selectTools({ readOnly, toolsets, routes }) {
  return TOOLS.filter((t) => toolsets.includes(t.set) && (!readOnly || t.access === "read") && (!routes || t.routes.every((r) => routes.includes(r))));
}
