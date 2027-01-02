import crypto from "node:crypto";
import { getPool, getPoolForDatabase } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { logSecurityEvent } from "./observability.js";
import { ensureTenantDatabase } from "./tenant-db.js";
import { markKeyVerified } from "./rate-limits.js";
import { agentConfig } from "./agent-config.js";
import { authenticateAgent, bearerToken } from "./agent-access.js";
import { isInstanceAdmin } from "./admin.js";
import { kratosAdminRequest } from "./kratos.js";

// ─── API Key helpers ───

const PREFIXES = { anon: "truss_pk_", service_role: "truss_sk_", queue: "truss_qk_" };

export function generateApiKey(keyType) {
  const prefix = PREFIXES[keyType] ?? PREFIXES.anon;
  const secret = crypto.randomBytes(32).toString("base64url");
  const fullKey = `${prefix}${secret}`;
  const hash = crypto.createHash("sha256").update(fullKey).digest("hex");
  return { fullKey, prefix: fullKey.slice(0, 12), hash };
}

/** Express guard: use after apiKeyAuth on endpoints that need a service_role key. */
export function requireServiceRole(req, res, next) {
  if (req.apiKey?.keyType !== "service_role") {
    return res.status(403).json({ error: "Management API requires a service_role key.", code: "INSUFFICIENT_PERMISSIONS" });
  }
  next();
}

/** Express guard: for routes that cover every account on the server, not only the key's own project. */
export async function requireServerKey(req, res, next) {
  if (req.apiKey?.keyType !== "service_role") return requireServiceRole(req, res, next);
  try {
    if (req.agent ? req.agent.isAdmin : await ownerIsServerAdmin(req.apiKey.tenantId)) return next();
  } catch {
    return res.status(503).json({ error: "The sign-in service is not available. Please try again." });
  }
  return res.status(403).json({ error: "This covers the whole server, so it needs a key made by a server administrator.", code: "INSUFFICIENT_PERMISSIONS" });
}

async function ownerIsServerAdmin(tenantId) {
  const { rows: [owner] } = await getPool().query(`select identity_id, is_admin from truss_internal.tenants where id::text = $1 and status = 'active'`, [tenantId]);
  if (!owner) return false;
  if (isInstanceAdmin(owner.is_admin, owner.identity_id)) return true;
  const identity = await kratosAdminRequest(`/admin/identities/${encodeURIComponent(owner.identity_id)}`).catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });
  return isInstanceAdmin(false, owner.identity_id, identity);
}

/** SQL: whoever made key k is shut out. Keys of a project that other people share keep working. */
export const KEY_OWNER_SHUT_OUT = `exists (
  select 1 from truss_internal.tenants t left join truss_internal.projects kp on kp.id::text = k.project_id::text
  where t.id = k.tenant_id and t.status <> 'active'
    and (select count(*) from truss_internal.org_members m where m.org_id = kp.org_id) < 2)`;

/** A queue key opens only the queue routes, so every other caller gets null for it. */
export async function resolveApiKey(rawKey, { queueKeys = false } = {}) {
  const pool = getPool();
  if (!pool || !rawKey) return null;
  const hash = crypto.createHash("sha256").update(rawKey).digest("hex");
  const result = await pool.query(
    `select k.id, k.key_type, k.label, k.revoked, k.rate_limit, k.tenant_id, k.project_id, k.queue_access,
            coalesce(k.data_tenant_id, o.owner_tenant_id, k.tenant_id) as data_tenant_id, ${KEY_OWNER_SHUT_OUT} as shut_out
     from truss_internal.api_keys k
     left join truss_internal.projects p on p.id::text = k.project_id::text
     left join truss_internal.organizations o on o.id = p.org_id
     where k.key_hash = $1 limit 1`,
    [hash]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  if (row.revoked || row.shut_out || (row.key_type === "queue" && !queueKeys)) return null;
  pool.query(`update truss_internal.api_keys set last_used_at = now() where id = $1`, [row.id]).catch(() => {});
  return { id: row.id, keyType: row.key_type, label: row.label, rateLimit: row.rate_limit, tenantId: row.tenant_id, projectId: row.project_id, dataTenantId: row.data_tenant_id, queueAccess: row.queue_access };
}

// ─── Rate limiter (in-memory, per key) ───
// Single-instance core has no plans/quotas — the limit is effectively unlimited unless
// a per-key rate_limit is explicitly configured on the api_keys row.

const RATE_LIMIT_WINDOW_MS = 60_000;
const rateBuckets = new Map();
// No plan-derived cap in the open-source core. -1 means "no limit".
const DEFAULT_RATE_LIMIT = -1;

export async function checkRateLimit(keyId, perKeyRateLimit = null) {
  const maxLimit = perKeyRateLimit != null ? perKeyRateLimit : DEFAULT_RATE_LIMIT;
  // -1 (or any negative) means unlimited — short-circuit without tracking.
  if (maxLimit < 0) return { allowed: true, remaining: -1, limit: -1 };
  const now = Date.now();
  let bucket = rateBuckets.get(keyId);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    rateBuckets.set(keyId, bucket);
  }
  bucket.count++;
  return { allowed: bucket.count <= maxLimit, remaining: Math.max(0, maxLimit - bucket.count), limit: maxLimit };
}

// Clean up stale buckets every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS * 2;
  for (const [k, v] of rateBuckets) {
    if (v.windowStart < cutoff) rateBuckets.delete(k);
  }
}, 300_000).unref();

// ─── API Key middleware for /v1/ routes ───

export const apiKeyAuth = (req, res, next) => authenticate(req, res, next, {});
export const queueKeyAuth = (req, res, next) => authenticate(req, res, next, { queueKeys: true });

async function authenticate(req, res, next, options) {
  const rawKey = req.headers["apikey"] || req.headers["x-api-key"];
  // Connected agents send the token from their browser sign-in instead of a key.
  const config = rawKey ? null : agentConfig();
  const token = config && bearerToken(req);
  if (token) return authenticateAgent(req, res, next, token, config);
  if (!rawKey) return res.status(401).json({ error: "Missing API key. Pass it via the apikey header." });
  try {
    await ensureInternalSchema();
    const key = await resolveApiKey(rawKey, options);
    if (!key && String(rawKey).startsWith(PREFIXES.queue) && !options.queueKeys) return res.status(403).json({ error: "A queue key works only with /v1/queues." });
    if (!key) return res.status(403).json({ error: "Invalid or revoked API key." });
    markKeyVerified(rawKey, key.id);
    const rate = await checkRateLimit(key.id, key.rateLimit);
    res.set("X-RateLimit-Limit", String(rate.limit));
    res.set("X-RateLimit-Remaining", String(rate.remaining));
    if (!rate.allowed) {
      const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "";
      logSecurityEvent("rate_limited", { key_id: key.id, path: req.path, limit: rate.limit }, ip, null);
      return res.status(429).json({ error: "Rate limit exceeded. Try again later." });
    }
    req.apiKey = key;

    // Resolve tenant context from API key so /v1/ routes are tenant-scoped
    if (key.tenantId) {
      req.tenant = { id: key.tenantId, fromApiKey: true };
      const dbName = await ensureTenantDatabase(key.dataTenantId);
      if (dbName) {
        req.tenantPool = getPoolForDatabase(dbName);
        req.tenantDbName = dbName;
      }
    }

    next();
  } catch (error) {
    return res.status(500).json({ error: "API key validation failed." });
  }
}
