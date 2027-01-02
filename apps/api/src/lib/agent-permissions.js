// What a connected AI agent may do: five areas, each off, read or write.
// Every /v1 route an agent can use is listed here. A route that is missing is refused.

export const AREAS = ["database", "diagnostics", "queues", "auth", "platform"];
export const LEVELS = ["off", "read", "write"];
export const DEFAULT_PERMISSIONS = { database: "read", diagnostics: "read", queues: "off", auth: "off", platform: "off" };
export const SCOPES = AREAS.flatMap((area) => [`${area}:read`, `${area}:write`]);

const rank = (level) => Math.max(LEVELS.indexOf(level), 0);
export const allows = (granted, needed) => rank(granted) >= rank(needed);
export const lower = (a, b) => (rank(a) <= rank(b) ? a : b) || "off";

/** Returns clean permissions, or null when the input is not exactly areas with known levels. */
export function parsePermissions(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (Object.keys(input).some((key) => !AREAS.includes(key))) return null;
  const out = {};
  for (const area of AREAS) {
    const level = input[area] ?? "off";
    if (!LEVELS.includes(level)) return null;
    out[area] = level;
  }
  return out;
}

export const toScopes = (permissions) => AREAS.filter((a) => allows(permissions[a], "read")).map((a) => `${a}:${permissions[a]}`);

export function fromScopes(scope) {
  const scopes = new Set(String(scope || "").split(/\s+/));
  return Object.fromEntries(AREAS.map((a) => [a, scopes.has(`${a}:write`) ? "write" : scopes.has(`${a}:read`) ? "read" : "off"]));
}

export const intersect = (...all) => Object.fromEntries(AREAS.map((a) => [a, all.map((p) => p?.[a] ?? "off").reduce(lower)]));

/** The most a person with this role in the organization can hand to an agent. */
export function roleCeiling(role) {
  if (role === "owner" || role === "admin") return { database: "write", diagnostics: "write", queues: "write", auth: "write", platform: "write" };
  if (role === "member") return { database: "write", diagnostics: "write", queues: "write", auth: "read", platform: "write" };
  if (role === "viewer") return { database: "read", diagnostics: "read", queues: "read", auth: "read", platform: "read" };
  return { database: "off", diagnostics: "off", queues: "off", auth: "off", platform: "off" };
}

// sql: the agent's own words reach Postgres, so it runs under a restricted database role.
// admin: covers the whole server. account: covers every project of the project's owner.
// ownProject: only the approved project's id. hide: fields removed from the answer.
const SECRETS = ["secret", "headers", "service_role_key", "anon_key", "db_connection_string", "connection_string"];
const db = (level) => ({ area: "database", level, sql: true });
const queue = (level) => ({ area: "queues", level, data: true });

const ROUTES = {
  "POST /v1/sql": { area: "database", level: (req) => (req?.body && req.body.read_only !== true ? "write" : "read"), sql: true },
  "POST /v1/sql/transaction": db("write"),
  "POST /v1/sql/explain": db("read"),
  "GET /v1/db/:table": db("read"),
  "POST /v1/db/:table": db("write"),
  "PATCH /v1/db/:table": db("write"),
  "DELETE /v1/db/:table": db("write"),
  "POST /v1/db/rpc/:function": db("write"),
  "GET /v1/database/schema": { area: "database", level: "read", data: true },
  "GET /v1/database/tables/:schema/:table": { area: "database", level: "read", data: true },

  "GET /v1/diagnostics/connections": { area: "diagnostics", level: "read", data: true },
  "GET /v1/diagnostics/locks": { area: "diagnostics", level: "read", data: true },
  "GET /v1/diagnostics/slow-queries": { area: "diagnostics", level: "read", data: true },
  "GET /v1/diagnostics/tables": { area: "diagnostics", level: "read", data: true },
  "GET /v1/advisors/security": { area: "diagnostics", level: "read", data: true },
  "GET /v1/advisors/performance": { area: "diagnostics", level: "read", data: true },
  "GET /v1/advisors/rls": { area: "diagnostics", level: "read", data: true },

  "GET /v1/queues": queue("read"),
  "POST /v1/queues": queue("write"),
  "GET /v1/queues/:queue": queue("read"),
  "PATCH /v1/queues/:queue": queue("write"),
  "GET /v1/queues/:queue/messages": queue("read"),
  "GET /v1/queues/:queue/messages/:id": queue("read"),
  "POST /v1/queues/:queue/messages": queue("write"),
  "DELETE /v1/queues/:queue/messages/:id": queue("write"),
  "POST /v1/queues/:queue/pull": queue("write"),
  "POST /v1/queues/:queue/ack": queue("write"),
  "POST /v1/queues/:queue/extend": queue("write"),
  "POST /v1/queues/:queue/redrive": queue("write"),

  "GET /v1/keys": { area: "auth", level: "read", account: true },
  "DELETE /v1/keys/:id": { area: "auth", level: "write", account: true },
  "GET /v1/oauth2/discovery": { area: "auth", level: "read" },
  "GET /v1/oauth2/clients": { area: "auth", level: "read", admin: true },
  "DELETE /v1/oauth2/clients/:id": { area: "auth", level: "write", admin: true },
  "GET /v1/auth/identities": { area: "auth", level: "read", admin: true },
  "GET /v1/auth/identities/:id": { area: "auth", level: "read", admin: true },

  "GET /v1/status": { area: "platform", level: "read", account: true, data: true },
  "GET /v1/modules": { area: "platform", level: "read" },
  "GET /v1/projects": { area: "platform", level: "read" },
  "GET /v1/projects/:id": { area: "platform", level: "read", ownProject: true, data: true, hide: [...SECRETS, "api_keys", "webhooks"] },
  "PATCH /v1/projects/:id": { area: "platform", level: "write", ownProject: true, hide: SECRETS },
  "GET /v1/branches": { area: "platform", level: "read", account: true, hide: SECRETS },
  "GET /v1/backups": { area: "platform", level: "read", account: true },
  "GET /v1/webhooks": { area: "platform", level: "read", account: true, hide: SECRETS },
  "GET /v1/webhooks/:id": { area: "platform", level: "read", account: true, hide: SECRETS },
  "GET /v1/realtime": { area: "platform", level: "read", account: true, hide: ["recent_events"] },
  "GET /v1/audit-logs": { area: "platform", level: "read", account: true },
  "GET /v1/storage/buckets": { area: "platform", level: "read", admin: true },
  "GET /v1/metrics": { area: "platform", level: "read", admin: true },
  "GET /v1/gateway/health": { area: "platform", level: "read" },
  "GET /v1/gateway/rules": { area: "platform", level: "read", admin: true },

  "GET /v1/agent": { area: null },
};
Object.freeze(ROUTES);

const QUEUE_URL = "Agents cannot change where a queue sends its messages. Do this in the console.";
const QUEUE_LOSS = "Agents cannot remove a queue or all its messages. Do this in the console.";
const NEVER = {
  "PUT /v1/queues/:queue/push": QUEUE_URL,
  "DELETE /v1/queues/:queue/push": QUEUE_URL,
  "POST /v1/queues/:queue/push/rotate-secret": QUEUE_URL,
  "DELETE /v1/queues/:queue": QUEUE_LOSS,
  "POST /v1/queues/:queue/purge": QUEUE_LOSS,
  "POST /v1/keys": "Agents cannot create API keys, because a key would keep working after the agent is removed.",
  "POST /v1/keys/:id/rotate": "Agents cannot create API keys, because a key would keep working after the agent is removed.",
  "POST /v1/oauth2/clients": "Agents cannot create OAuth2 clients, because a client would keep working after the agent is removed.",
};

export const routeKey = (req) => `${req.method} ${typeof req.route?.path === "string" ? req.route.path : ""}`;

/** Decides one request. Returns { rule } or { refused, scope? }. */
export function decide(key, access, req) {
  if (!Object.hasOwn(ROUTES, key)) return { refused: NEVER[key] || "This is not available to connected agents." };
  const rule = ROUTES[key];
  if (rule.area === null) return { rule };
  const level = typeof rule.level === "function" ? rule.level(req) : rule.level;
  if (!allows(access.permissions[rule.area], level)) {
    return { refused: `This agent was not given "${rule.area}: ${level}".`, scope: `${rule.area}:${level}` };
  }
  if (rule.admin && !access.isAdmin) return { refused: "This covers the whole server, so only agents approved by a server admin can use it." };
  if (rule.account && !access.ownsAccount) return { refused: "This covers more than the approved project, so this agent cannot use it." };
  if ((rule.sql || rule.data) && access.sharedDatabase) return { refused: "This project shares its database with another organization, so agents cannot use it." };
  if (rule.ownProject && req && String(req.params?.id) !== access.projectId) return { refused: "This agent was approved for another project." };
  return { rule: { ...rule, level } };
}

/** The routes an agent can use, so the MCP server lists only tools that will work. */
export const allowedRoutes = (access) => Object.keys(ROUTES).filter((key) => decide(key, access, null).rule);

/** Copies a JSON value without the named fields, at any depth. */
export function hideFields(value, names) {
  if (Array.isArray(value)) return value.map((v) => hideFields(v, names));
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !names.includes(k)).map(([k, v]) => [k, hideFields(v, names)]));
}
