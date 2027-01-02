import express from "express";
import { OATHKEEPER_ADMIN_URL, OATHKEEPER_ADMIN_TOKEN, OATHKEEPER_PROXY_URL, getPool } from "../lib/state.js";
import { oathkeeperAdminRequest } from "../lib/oathkeeper.js";
import { ensureInternalSchema } from "../lib/internal.js";
import { OATHKEEPER_RULES_PATH, assertSafeAddresses, listRules, parseMatchUrl, ruleFromRow, saveRule, syncGatewayRules, toOathkeeperRule, waitUntilLoaded } from "../lib/gateway-rules.js";
import { assertPublicUrl, fetchPublic } from "../lib/ssrf.js";
import { adminMiddleware } from "../lib/session.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "oathkeeper" });

export const router = express.Router();

// ─── Tenant isolation ───
// Gateway rules are per-tenant. Each tenant manages their own rules,
// stored in truss_internal.gateway_rules and written to the file Oathkeeper watches.
// Rule IDs are namespaced per tenant to prevent collisions.

function requireTenant(req, res) {
  if (!req.tenant) {
    res.status(401).json({ error: "Authentication required." });
    return false;
  }
  return true;
}

// ─── Health — auth required, any tenant ───

router.get("/api/oathkeeper/health", async (req, res) => {
  if (!requireTenant(req, res)) return;
  if (!OATHKEEPER_ADMIN_URL && !OATHKEEPER_PROXY_URL) {
    return res.json({ ok: false, status: "not_configured", adminConfigured: false, proxyUrl: null });
  }
  try {
    const adminBase = OATHKEEPER_ADMIN_URL || OATHKEEPER_PROXY_URL;
    const headers = {};
    if (OATHKEEPER_ADMIN_TOKEN) headers.Authorization = `Bearer ${OATHKEEPER_ADMIN_TOKEN}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const r = await fetch(`${adminBase}/health/alive`, { headers, signal: controller.signal });
    clearTimeout(timeout);
    const data = await r.json();
    return res.json({ ok: true, health: data, adminConfigured: !!OATHKEEPER_ADMIN_URL, proxyUrl: OATHKEEPER_PROXY_URL || null });
  } catch (e) {
    log.warn({ err: e instanceof Error ? e.message : "unknown" }, "Oathkeeper health check failed");
    // Return 200 with ok:false so dashboard doesn't log a network error
    return res.json({ ok: false, status: "unreachable", error: e instanceof Error ? e.message : "Oathkeeper unreachable", adminConfigured: !!OATHKEEPER_ADMIN_URL, proxyUrl: OATHKEEPER_PROXY_URL || null });
  }
});

// ─── Access Rules (read: auth required; write: admin-only) ───

router.get("/api/oathkeeper/rules", async (req, res) => {
  if (!requireTenant(req, res)) return;
  const pool = getPool();
  const tenantId = req.tenant?.id;
  try {
    // Postgres is the source of truth for per-tenant rules
    if (pool && tenantId) {
      return res.json(await listRules(pool, tenantId));
    }
    return res.json([]);
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to fetch rules." });
  }
});

router.get("/api/oathkeeper/rules/:id", async (req, res) => {
  if (!requireTenant(req, res)) return;
  const pool = getPool();
  const tenantId = req.tenant?.id;
  try {
    if (pool && tenantId) {
      await ensureInternalSchema();
      const { rows } = await pool.query(
        `SELECT * FROM truss_internal.gateway_rules WHERE rule_id = $1 AND tenant_id = $2`,
        [req.params.id, tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ error: "Rule not found." });
      return res.json(ruleFromRow(rows[0]));
    }
    return res.status(404).json({ error: "Rule not found." });
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to fetch rule." });
  }
});

async function writeRules(pool) {
  try { await syncGatewayRules(pool); } catch (err) {
    log.error({ err: err.message }, "failed to write the gateway rules");
    throw new Error(`The change is saved, but the gateway did not receive it (${err.code || "unknown error"}). Truss tries again every 30 seconds.`, { cause: err });
  }
}

// ─── Create / Update Rule (admin-only) ───

router.put("/api/oathkeeper/rules", adminMiddleware, async (req, res) => {
  if (!requireTenant(req, res)) return;
  try {
    const rule = req.body;
    if (!rule || !rule.id) return res.status(400).json({ error: "Rule body with 'id' is required." });
    if (OATHKEEPER_RULES_PATH) {
      try {
        rule.match = { ...rule.match, url: parseMatchUrl(rule.match?.url).url };
        toOathkeeperRule(req.tenant.id, rule);
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
    }
    // SSRF guard: validate the upstream URL and any absolute http(s) match URL before storing/syncing
    try {
      if (OATHKEEPER_RULES_PATH) await assertSafeAddresses(rule);
      else {
        if (rule.upstream?.url) await assertPublicUrl(rule.upstream.url);
        if (rule.match?.url && /^https?:\/\//i.test(rule.match.url)) await assertPublicUrl(rule.match.url);
      }
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    // Save to Postgres (source of truth for tenant isolation)
    const pool = getPool();
    if (pool && req.tenant?.id) {
      const { url: upstreamUrl = "", ...upstreamOptions } = rule.upstream || {};
      await saveRule(pool, req.tenant.id, rule, (db) => db.query(
        `INSERT INTO truss_internal.gateway_rules (rule_id, match_url, match_methods, authenticator, authorizer, mutator, upstream_url, description, tenant_id, upstream_options, error_handlers)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (rule_id, tenant_id) DO UPDATE SET match_url = $2, match_methods = $3, authenticator = $4, authorizer = $5, mutator = $6, upstream_url = $7, description = $8, upstream_options = $10, error_handlers = $11, updated_at = now()`,
        [rule.id, rule.match?.url || '', rule.match?.methods || [], JSON.stringify(rule.authenticators || []), JSON.stringify(rule.authorizer || {}), JSON.stringify(rule.mutators || []), upstreamUrl, rule.description || '', req.tenant.id, JSON.stringify(upstreamOptions), JSON.stringify(rule.errors || [])]
      ));
    }
    // Audit log
    try {
      await pool.query(
        `INSERT INTO truss_internal.audit_logs (action, actor, resource_type, resource_id, payload, tenant_id) VALUES ($1, $2, $3, $4, $5, $6)`,
        ["oathkeeper.rule.upsert", "dashboard", "gateway_rule", rule.id, JSON.stringify({ match: rule.match }), req.tenant.id]
      );
    } catch { /* best-effort */ }
    log.info({ ruleId: rule.id }, "gateway rule upserted");
    if (!OATHKEEPER_RULES_PATH) {
      log.warn({ ruleId: rule.id }, "OATHKEEPER_RULES_PATH is not set: rule saved to DB only");
      return res.json(rule);
    }
    await writeRules(pool);
    if (!await waitUntilLoaded(toOathkeeperRule(req.tenant.id, rule))) {
      return res.status(502).json({ error: "The rule is saved, but the gateway did not load it. Check the handler settings and that the gateway is running." });
    }
    return res.json(rule);
  } catch (e) {
    if (e.status === 409) return res.status(409).json({ error: e.message });
    log.error({ err: e instanceof Error ? e.message : "unknown" }, "failed to save gateway rule");
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to save rule." });
  }
});

// ─── Delete Rule (admin-only) ───

router.delete("/api/oathkeeper/rules/:id", adminMiddleware, async (req, res) => {
  if (!requireTenant(req, res)) return;
  try {
    // Delete from Postgres (source of truth)
    const pool = getPool();
    if (pool && req.tenant?.id) {
      await pool.query(`DELETE FROM truss_internal.gateway_rules WHERE rule_id = $1 AND tenant_id = $2`, [req.params.id, req.tenant.id]);
    }
    // Audit log
    try {
      await pool.query(
        `INSERT INTO truss_internal.audit_logs (action, actor, resource_type, resource_id, payload, tenant_id) VALUES ($1, $2, $3, $4, $5, $6)`,
        ["oathkeeper.rule.delete", "dashboard", "gateway_rule", req.params.id, "{}", req.tenant.id]
      );
    } catch { /* best-effort */ }
    log.info({ ruleId: req.params.id }, "gateway rule deleted");
    if (OATHKEEPER_RULES_PATH) await writeRules(pool);
    return res.json({ ok: true });
  } catch (e) {
    log.error({ ruleId: req.params.id, err: e instanceof Error ? e.message : "unknown" }, "failed to delete gateway rule");
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to delete rule." });
  }
});

// ─── Credentials (admin-only) ───

router.get("/api/oathkeeper/credentials", async (req, res) => {
  if (!requireTenant(req, res)) return;
  try {
    const creds = await oathkeeperAdminRequest("/credentials");
    return res.json(creds);
  } catch (e) {
    // Some Oathkeeper versions don't expose /credentials
    return res.json({ keys: [] });
  }
});

// ─── Version / Info — auth required, any tenant ───

router.get("/api/oathkeeper/version", async (req, res) => {
  if (!requireTenant(req, res)) return;
  try {
    const version = await oathkeeperAdminRequest("/version");
    return res.json(version);
  } catch {
    // Most Oathkeeper versions have no /version, and the health check reports one that is down.
    return res.json({ version: null });
  }
});

// ─── Judge endpoint (admin-only — can probe arbitrary URLs) ───

router.post("/api/oathkeeper/judge", adminMiddleware, async (req, res) => {
  if (!requireTenant(req, res)) return;
  if (!OATHKEEPER_PROXY_URL) return res.status(503).json({ error: "OATHKEEPER_PROXY_URL not configured" });
  const { url, method, headers: customHeaders } = req.body || {};
  if (!url) return res.status(400).json({ error: "url is required." });
  try { await assertPublicUrl(url); } catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    const r = await fetchPublic(url, { method: method || "GET", headers: customHeaders || {} });
    let body = r.text;
    if ((r.headers["content-type"] || "").includes("application/json")) {
      try { body = JSON.parse(r.text); } catch { body = null; }
    }
    return res.json({ status: r.status, headers: r.headers, body });
  } catch (e) {
    return res.status(502).json({ error: e instanceof Error ? e.message : "Request failed." });
  }
});
