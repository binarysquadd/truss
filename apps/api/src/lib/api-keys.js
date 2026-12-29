import crypto from "node:crypto";
import { getPool, getPoolForDatabase } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { logSecurityEvent } from "./observability.js";
import { ensureTenantDatabase } from "./tenant-db.js";
import { markKeyVerified } from "./rate-limits.js";
import { agentConfig } from "./agent-config.js";
import { authenticateAgent, bearerToken } from "./agent-access.js";

// ─── API Key helpers ───

export function generateApiKey(keyType) {
  const prefix = keyType === "service_role" ? "truss_sk_" : "truss_pk_";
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

/** SQL: whoever made key k is shut out. Keys of a project that other people share keep working. */
export const KEY_OWNER_SHUT_OUT = `exists (
  select 1 from truss_internal.tenants t left join truss_internal.projects kp on kp.id::text = k.project_id::text
  where t.id = k.tenant_id and t.status <> 'active'
    and (select count(*) from truss_internal.org_members m where m.org_id = kp.org_id) < 2)`;

export async function resolveApiKey(rawKey) {
  const pool = getPool();
  if (!pool || !rawKey) return null;
  const hash = crypto.createHash("sha256").update(rawKey).digest("hex");
  const result = await pool.query(
    `select k.id, k.key_type, k.label, k.revoked, k.rate_limit, k.tenant_id, k.project_id,
            coalesce(k.data_tenant_id, o.owner_tenant_id, k.tenant_id) as data_tenant_id, ${KEY_OWNER_SHUT_OUT} as shut_out
     from truss_internal.api_keys k
     left join truss_internal.projects p on p.id::text = k.project_id::text
     left join truss_internal.organizations o on o.id = p.org_id
     where k.key_hash = $1 limit 1`,
    [hash]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  if (row.revoked || row.shut_out) return null;
  pool.query(`update truss_internal.api_keys set last_used_at = now() where id = $1`, [row.id]).catch(() => {});
  return { id: row.id, keyType: row.key_type, label: row.label, rateLimit: row.rate_limit, tenantId: row.tenant_id, projectId: row.project_id, dataTenantId: row.data_tenant_id };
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

export async function apiKeyAuth(req, res, next) {
  const rawKey = req.headers["apikey"] || req.headers["x-api-key"];
  // Connected agents send the token from their browser sign-in instead of a key.
  const config = rawKey ? null : agentConfig();
  const token = config && bearerToken(req);
  if (token) return authenticateAgent(req, res, next, token, config);
  if (!rawKey) return res.status(401).json({ error: "Missing API key. Pass it via the apikey header." });
  try {
    await ensureInternalSchema();
    const key = await resolveApiKey(rawKey);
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
