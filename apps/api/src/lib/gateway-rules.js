// Turns the gateway rules stored in Postgres into Oathkeeper's rules file.
import { createHash } from "node:crypto";
import { HYDRA_ADMIN_URL, HYDRA_PUBLIC_URL, KETO_READ_URL, KRATOS_PUBLIC_URL, OATHKEEPER_ADMIN_URL, getPool } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { oathkeeperAdminRequest } from "./oathkeeper.js";
import { rebuildFile, withFileLock } from "./shared-file.js";
import { assertPublicUrl } from "./ssrf.js";
import logger from "./logger.js";

const log = logger.child({ module: "gateway-rules" });

export const OATHKEEPER_RULES_PATH = (process.env.OATHKEEPER_RULES_PATH || "").trim();
// Private addresses the server owner lets rules forward to, as "host:port,host:port"
const ALLOWED_UPSTREAMS = new Set((process.env.GATEWAY_ALLOWED_UPSTREAMS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

// What the bundled Oathkeeper configuration turns on
const HANDLERS = {
  authenticators: ["noop", "unauthorized", "anonymous", "cookie_session", "bearer_token", "oauth2_introspection", "jwt"],
  authorizer: ["allow", "deny", "remote_json"],
  mutators: ["noop", "header"],
  errors: ["json"],
};
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"];
const OWN_SERVICES = [[KRATOS_PUBLIC_URL, "/sessions/whoami"], [HYDRA_ADMIN_URL, "/admin/oauth2/introspect"], [HYDRA_PUBLIC_URL, "/.well-known/jwks.json"], [KETO_READ_URL, "/relation-tuples/check"]]
  .filter(([base]) => base).map(([base, path]) => base.replace(/\/+$/, "") + path);

// One broken pattern stops Oathkeeper for every rule, so only this small part of its regex syntax is allowed.
const ATOM = String.raw`(?:[\w\-/~%@:,=&!]|\\[dw.\-]|\.|\[\^?[\w\-/.]+\])(?:[*+?]|\{\d{1,3}(?:,\d{1,3})?\})?|\|`;
const PATTERN = new RegExp(String.raw`^(?:${ATOM}|\((?:${ATOM})+\))+$`);
const MAX_WILDCARDS = 4;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hostnameOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };

/** Splits "https://host/path/<pattern>" and rewrites the globs <*> and <**>. Throws when it is not usable. */
export function parseMatchUrl(raw) {
  let url = String(raw || "").trim();
  // The dashboard's templates wrap the whole address in < >
  const wrapped = url.match(/^<(https?:\/\/.*)>$/i);
  if (wrapped) url = wrapped[1];
  const parts = url.match(/^(https?):\/\/([a-z0-9.-]+)(:\d{1,5})?(\/.*)?$/i);
  if (!parts) throw new Error("The match URL must start with http:// or https:// and a full host name. Patterns are only allowed in the path.");
  const [, scheme, hostname, port = "", path = "/"] = parts;
  let wildcards = 0;
  const pattern = path.split(/(<[^<>]*>)/).map((part, i) => {
    if (i % 2 === 0) {
      if (/[<>?#\s\\]/.test(part)) throw new Error("The match URL path cannot contain spaces, ?, # or unpaired < >.");
      return part;
    }
    const inner = { "*": "[^/]+", "**": ".*" }[part.slice(1, -1)] || part.slice(1, -1);
    wildcards += (inner.match(/[*+]/g) || []).length;
    try {
      if (!PATTERN.test(inner)) throw new Error();
      new RegExp(inner);
    } catch { throw new Error(`The pattern ${part} is not supported. Use <**>, <*>, <.*>, <[0-9]+> or <(a|b)>.`); }
    return `<${inner}>`;
  }).join("");
  if (wildcards > MAX_WILDCARDS) throw new Error(`A match URL can have at most ${MAX_WILDCARDS} wildcards.`);
  return { url, hostname: hostname.toLowerCase(), pattern: `${scheme}://${hostname}${port}`.toLowerCase() + pattern };
}

function handlers(kind, list) {
  for (const item of list) {
    if (!isObject(item) || !HANDLERS[kind].includes(item.handler)) throw new Error(`'${item?.handler}' is not one of the ${kind} that are turned on: ${HANDLERS[kind].join(", ")}.`);
    if (item.config != null && !isObject(item.config)) throw new Error(`The configuration of '${item.handler}' must be a JSON object.`);
  }
  return list.map(({ handler, config }) => ({ handler, ...(config ? { config } : {}) }));
}

/** One rule in Oathkeeper's format. Throws when Oathkeeper could not use it. */
export function toOathkeeperRule(tenantId, rule) {
  if (typeof rule.id !== "string" || !/^[\w.-]{1,100}$/.test(rule.id)) throw new Error("The rule ID can only have letters, digits, dots, dashes and underscores.");
  const { pattern, hostname } = parseMatchUrl(rule.match?.url);
  const consoleHost = hostnameOf(process.env.TRUSS_PUBLIC_URL);
  if (hostname === consoleHost) throw new Error("This is the address of the Truss console. Use another host name for the gateway.");
  const methods = Array.isArray(rule.match.methods) ? rule.match.methods.map((m) => String(m).toUpperCase()) : [];
  if (!methods.length || methods.some((m) => !METHODS.includes(m))) throw new Error("Choose at least one HTTP method.");
  if (!Array.isArray(rule.authenticators) || !rule.authenticators.length) throw new Error("Choose at least one authenticator.");
  if (!isObject(rule.authorizer) || !rule.authorizer.handler) throw new Error("Choose an authorizer.");
  if (!Array.isArray(rule.mutators) || !rule.mutators.length) throw new Error("Choose at least one mutator. Use 'noop' to change nothing.");
  let upstream;
  try { upstream = new URL(rule.upstream?.url); } catch { throw new Error("The upstream URL is missing or not valid."); }
  if (!/^https?:$/.test(upstream.protocol)) throw new Error("The upstream URL must start with http:// or https://.");
  const built = {
    id: `${tenantId}:${rule.id}`,
    match: { url: pattern, methods },
    authenticators: handlers("authenticators", rule.authenticators),
    authorizer: handlers("authorizer", [rule.authorizer])[0],
    mutators: handlers("mutators", rule.mutators),
    errors: handlers("errors", Array.isArray(rule.errors) ? rule.errors : []),
    upstream: { url: upstream.href, preserve_host: rule.upstream.preserve_host === true, strip_path: String(rule.upstream.strip_path || "") },
  };
  // Tells waitUntilLoaded which version of the rule Oathkeeper has
  return { ...built, description: createHash("sha256").update(JSON.stringify(built)).digest("hex") };
}

/** Rejects upstreams and handler settings that point at private addresses. */
export async function assertSafeAddresses(rule) {
  const { url } = parseMatchUrl(rule.match?.url);
  await assertPublicUrl(url.replace(/<.*$/, ""));
  const upstream = new URL(rule.upstream.url);
  const port = upstream.port || (upstream.protocol === "https:" ? "443" : "80");
  if (!ALLOWED_UPSTREAMS.has(`${upstream.hostname}:${port}`)) await assertPublicUrl(upstream.href);
  const check = async (value) => {
    if (typeof value === "string" && /^\s*[a-z][a-z0-9+.-]*:\/\//i.test(value) && !OWN_SERVICES.includes(value)) await assertPublicUrl(value);
    else if (value && typeof value === "object") for (const v of Object.values(value)) await check(v);
  };
  for (const h of [...rule.authenticators, rule.authorizer, ...rule.mutators, ...(rule.errors || [])]) await check(h.config);
}

const parsed = (v, fallback) => (typeof v === "string" ? JSON.parse(v) : v) || fallback;

/** A stored row as the rule the dashboard and the API use. */
export function ruleFromRow(r) {
  const authorizer = parsed(r.authorizer, {});
  const errors = parsed(r.error_handlers, []);
  return {
    id: r.rule_id,
    description: r.description || "",
    match: { url: r.match_url, methods: r.match_methods || [] },
    authenticators: parsed(r.authenticator, []),
    // Versions before 0.5.1 lost the authorizer and stored an empty list
    authorizer: Array.isArray(authorizer) ? authorizer[0] || {} : authorizer,
    mutators: parsed(r.mutator, []),
    ...(errors.length ? { errors } : {}),
    upstream: { url: r.upstream_url || "", ...parsed(r.upstream_options, {}) },
  };
}

export async function listRules(pool, tenantId) {
  await ensureInternalSchema();
  const { rows } = await pool.query(`SELECT * FROM truss_internal.gateway_rules WHERE tenant_id = $1 ORDER BY created_at DESC`, [tenantId]);
  return rows.map(ruleFromRow);
}

/** Builds every tenant's rules. A host name belongs to the tenant that used it first. */
export async function buildRules(db) {
  const { rows } = await db.query(`SELECT * FROM truss_internal.gateway_rules ORDER BY created_at, id`);
  const owners = new Map();
  const content = [];
  const skipped = [];
  for (const row of rows) {
    try {
      const rule = toOathkeeperRule(row.tenant_id, ruleFromRow(row));
      const { hostname } = parseMatchUrl(row.match_url);
      if (!owners.has(hostname)) owners.set(hostname, row.tenant_id);
      if (owners.get(hostname) !== row.tenant_id) throw new Error("the host name is used by another account");
      content.push(rule);
    } catch (err) {
      skipped.push({ tenantId: row.tenant_id, ruleId: row.rule_id, reason: err.message });
    }
  }
  return { content, skipped, owners };
}

/** Runs `save(client)` unless another tenant already uses the rule's host name. */
export function saveRule(pool, tenantId, rule, save) {
  if (!OATHKEEPER_RULES_PATH) return save(pool);
  const { hostname } = parseMatchUrl(rule.match.url);
  return withFileLock(pool, OATHKEEPER_RULES_PATH, async (client) => {
    const { owners } = await buildRules(client);
    if ((owners.get(hostname) ?? tenantId) !== tenantId) throw Object.assign(new Error("Another account on this server already uses this host name. Use a different one."), { status: 409 });
    return save(client);
  });
}

let lastSkipped = "[]";

/** Writes every tenant's rules to the file Oathkeeper watches. */
export async function syncGatewayRules(pool) {
  const built = await rebuildFile(pool, OATHKEEPER_RULES_PATH, buildRules);
  const skipped = JSON.stringify(built.skipped);
  if (skipped !== lastSkipped && built.skipped.length) log.warn({ skipped: built.skipped }, "some gateway rules are not valid and were left out of Oathkeeper");
  lastSkipped = skipped;
  return built;
}

/** Runs at startup and every 30 seconds: covers a failed write and changes made on another API server. */
export async function refreshGatewayRules() {
  const pool = getPool();
  if (!OATHKEEPER_RULES_PATH || !pool) return;
  try {
    await ensureInternalSchema();
    await syncGatewayRules(pool);
  } catch (err) {
    log.error({ err: err.message }, "failed to write the gateway rules");
  }
}

/** Waits a few seconds for Oathkeeper to load this version of the rule. Returns false when it did not. */
export async function waitUntilLoaded(rule, timeoutMs = 4000) {
  if (!OATHKEEPER_ADMIN_URL) return false;
  const end = Date.now() + timeoutMs;
  do {
    const loaded = await oathkeeperAdminRequest(`/rules/${encodeURIComponent(rule.id)}`).catch(() => null);
    if (loaded?.description === rule.description) return true;
    await new Promise((r) => setTimeout(r, 150));
  } while (Date.now() < end);
  return false;
}
