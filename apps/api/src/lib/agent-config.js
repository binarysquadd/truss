// Browser sign-in for AI agents: the public addresses, and whether it is switched on.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const isLoopbackHost = (hostname) => LOOPBACK.has(hostname);

/** Returns null when sign-in is off or cannot be offered safely. Otherwise { issuer, resource }. */
export function agentConfig(env = process.env) {
  if (/^(0|false|no|off)$/i.test((env.TRUSS_MCP_OAUTH || "").trim())) return null;
  if (!env.TRUSS_PUBLIC_URL || !env.HYDRA_PUBLIC_URL || !env.HYDRA_ADMIN_URL) return null;
  // Without console sign-in there is no user who could approve an agent.
  if (env.TRUSS_AUTH_REQUIRED === "false" && env.NODE_ENV !== "production") return null;
  let url;
  try { url = new URL(env.TRUSS_PUBLIC_URL.trim()); } catch { return null; }
  // Tokens must not travel in clear text, and discovery needs the root of the host.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) return null;
  if (url.pathname !== "/") return null;
  return { issuer: url.origin, resource: `${url.origin}/mcp` };
}

export const resourceMetadataUrl = (config) => `${config.issuer}/.well-known/oauth-protected-resource/mcp`;
