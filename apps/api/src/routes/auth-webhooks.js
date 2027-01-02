// Webhooks for sign-in events of the whole server. For server administrators only.
import express from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { getPool } from "../lib/state.js";
import { ensureInternalSchema, writeAuditLog } from "../lib/internal.js";
import { serverAdmin } from "../lib/session.js";
import { assertPublicUrl, fetchPublic } from "../lib/ssrf.js";
import { decryptValue, encryptValue } from "./connections.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "auth-webhooks" });

export const router = express.Router();

export const AUTH_EVENTS = ["auth.login", "auth.register", "auth.recovery", "auth.verification", "auth.logout"];
const MAX_WEBHOOKS = 20;
const keyOf = (tenantId) => `auth_webhooks_${tenantId}`;

const webhookShape = z.object({
  id: z.string().max(64).optional(),
  name: z.string().trim().max(100).default(""),
  url: z.string().trim().max(2000).pipe(z.url("Enter a full webhook URL.")),
  secret: z.string().max(200).default(""),
  events: z.array(z.enum(AUTH_EVENTS, "Unknown event.")).min(1, "Choose at least one event."),
  enabled: z.boolean().default(true),
});

function parse(value) {
  try {
    const list = JSON.parse(value || "[]");
    // Webhooks saved before 0.5.1 have no id.
    return Array.isArray(list) ? list.map((hook, i) => ({ ...hook, id: hook.id || `saved-${i}` })) : [];
  } catch { return []; }
}

async function load(tenantId) {
  await ensureInternalSchema();
  const { rows } = await getPool().query(`select value from truss_internal.billing_config where key = $1 and tenant_id is null`, [keyOf(tenantId)]);
  return parse(rows[0]?.value);
}

// The secret stays on the server; the console only learns that there is one.
const shown = ({ secret, ...hook }) => ({ ...hook, secret: "", hasSecret: Boolean(secret) });

const sign = (body, secret) => crypto.createHmac("sha256", decryptValue(secret)).update(body).digest("hex");

const post = async (hook, body) => fetchPublic(hook.url, {
  method: "POST", body,
  headers: { "Content-Type": "application/json", ...(hook.secret ? { "X-Webhook-Signature": sign(body, hook.secret) } : {}) },
});

const fail = (res, err, what) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message });
  log.error({ err: err.message }, what);
  return res.status(500).json({ error: what });
};

router.get("/api/auth/webhooks", serverAdmin, async (req, res) => {
  try {
    return res.json({ webhooks: (await load(req.tenant.id)).map(shown) });
  } catch (err) {
    return fail(res, err, "Failed to load auth webhooks.");
  }
});

router.put("/api/auth/webhooks", serverAdmin, async (req, res) => {
  try {
    const { webhooks } = z.object({ webhooks: z.array(webhookShape, "webhooks must be a list.").max(MAX_WEBHOOKS, `At most ${MAX_WEBHOOKS} webhooks.`) }).parse(req.body);
    for (const { url } of webhooks) {
      try { await assertPublicUrl(url); } catch (err) { return res.status(400).json({ error: `Invalid webhook url: ${err.message}` }); }
    }
    const saved = new Map((await load(req.tenant.id)).map((hook) => [hook.id, hook]));
    const next = webhooks.map((hook) => {
      const before = saved.get(hook.id);
      // A stored secret only stays with the address it was made for.
      const secret = hook.secret ? encryptValue(hook.secret) : before?.url === hook.url ? before.secret || "" : "";
      return { ...hook, id: before ? hook.id : crypto.randomUUID(), secret };
    });
    await getPool().query(
      `insert into truss_internal.billing_config (key, value, tenant_id) values ($1, $2, null)
       on conflict (key) where tenant_id is null do update set value = $2, updated_at = now()`,
      [keyOf(req.tenant.id), JSON.stringify(next)]
    );
    await writeAuditLog(req.tenant.email || req.tenant.id, "admin.auth_webhooks.update", "settings", null, { count: next.length }, req.tenant.id);
    return res.json({ ok: true, webhooks: next.map(shown) });
  } catch (err) {
    return fail(res, err, "Failed to save auth webhooks.");
  }
});

router.post("/api/auth/webhooks/test", serverAdmin, async (req, res) => {
  try {
    const { id, url, secret, event } = z.object({
      id: z.string().max(64).optional(), url: z.url("url is required").max(2000), secret: z.string().max(200).default(""), event: z.enum(AUTH_EVENTS, "Unknown event.").default("auth.login"),
    }).parse(req.body);
    try { await assertPublicUrl(url); } catch (err) { return res.status(400).json({ error: err.message }); }
    const saved = secret ? null : (await load(req.tenant.id)).find((hook) => hook.id === id && hook.url === url);
    const body = JSON.stringify({
      event, timestamp: new Date().toISOString(), test: true,
      data: { identity_id: "00000000-0000-0000-0000-000000000000", email: "test@example.com" },
    });
    try {
      const answer = await post({ url, secret: secret || saved?.secret }, body);
      return res.json({ ok: answer.status >= 200 && answer.status < 300, status: answer.status });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "Webhook request failed" });
    }
  } catch (err) {
    return fail(res, err, "Webhook test failed.");
  }
});

/** Tells every webhook that asked for this event. Never waits and never throws. */
export function fireAuthWebhooks(event, data) {
  const deliver = async () => {
    const { rows } = await getPool().query(
      `select c.value from truss_internal.billing_config c join truss_internal.tenants t on c.key = 'auth_webhooks_' || t.id
       where c.tenant_id is null and t.status = 'active'`);
    const body = JSON.stringify({ event, timestamp: new Date().toISOString(), data });
    for (const hook of rows.flatMap((row) => parse(row.value))) {
      if (!hook.enabled || !hook.url || !hook.events?.includes(event)) continue;
      post(hook, body).catch((err) => log.warn({ webhook: hook.name, event, err: err?.message }, "auth webhook was not delivered"));
    }
  };
  if (getPool()) deliver().catch((err) => log.warn({ event, err: err?.message }, "could not load auth webhooks"));
}
