// Permissions (Ory Keto). Everyone shares one Keto, so each account's objects carry a prefix that never leaves this file.
import express from "express";
import { z } from "zod";
import { KETO_READ_URL, KETO_WRITE_URL, KETO_ADMIN_TOKEN, getPool } from "../lib/state.js";
import { adminMiddleware } from "../lib/session.js";
import { fetchWithTimeout } from "../lib/helpers.js";
import { writeAuditLog } from "../lib/internal.js";
import logger from "../lib/logger.js";
import { trackFeature } from "../lib/observability.js";

const log = logger.child({ module: "keto" });

export const router = express.Router();

const TIMEOUT_MS = 8000;
const SCAN_PAGE = 250;
const MAX_SCANNED_PAGES = 40;
const MAX_BATCH = 500;
const MAX_CHECKS = 50;

const prefixOf = (req) => `t_${req.tenant.id}__`;
const refuse = (status, message) => Object.assign(new Error(message), { status, isAnswer: true });

const text = z.string().trim().min(1, "namespace, object, relation and a subject are required.").max(500, "This value is too long.");
const subjectSet = z.object({ namespace: text, object: text, relation: z.string().trim().max(500).default("") });
const tupleShape = z.object({ namespace: text, object: text, relation: text, subject_id: text.optional(), subject_set: subjectSet.optional() })
  .refine((t) => Boolean(t.subject_id) !== Boolean(t.subject_set), "Give either subject_id or subject_set.");

/** Moves objects into, or out of, the part of Keto that belongs to one account. */
const mapObjects = (tuple, change) => ({
  ...tuple, object: change(tuple.object),
  ...(tuple.subject_set ? { subject_set: { ...tuple.subject_set, object: change(tuple.subject_set.object) } } : {}),
});
const own = (tuple, prefix) => mapObjects(tuple, (object) => `${prefix}${object}`);
const isOwn = (tuple, prefix) => tuple.object?.startsWith(prefix);
const strip = (tuple, prefix) => mapObjects(tuple, (object) => (object?.startsWith(prefix) ? object.slice(prefix.length) : object));

function stripTree(node, prefix) {
  if (!node || typeof node !== "object") return node;
  const out = node.object ? strip(node, prefix) : { ...node };
  if (out.tuple) out.tuple = strip(out.tuple, prefix);
  if (out.children) out.children = out.children.map((child) => stripTree(child, prefix));
  return out;
}

async function keto(base, path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetchWithTimeout(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(base === KETO_WRITE_URL && KETO_ADMIN_TOKEN ? { Authorization: `Bearer ${KETO_ADMIN_TOKEN}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, TIMEOUT_MS);
  } catch (err) {
    log.error({ err: err.message, path: path.split("?")[0] }, "could not reach Keto");
    throw refuse(502, "The permissions service (Ory Keto) cannot be reached. Please try again.");
  }
  const data = await res.json().catch(() => null);
  // A refused check is an answer, although Keto sends it with status 403.
  if (res.ok || typeof data?.allowed === "boolean") return data;
  const reason = data?.error?.reason || data?.error?.message || `Keto answered ${res.status}.`;
  throw refuse(res.status >= 500 ? 502 : 400, /namespace/i.test(reason) ? "This namespace does not exist in Ory Keto. Add it to the Keto configuration first." : reason);
}

const answer = (url, name, work) => async (req, res) => {
  try {
    if (!req.tenant) throw refuse(401, "Authentication required.");
    if (!url) throw refuse(503, `The permissions service (Ory Keto) is not set up. Set ${name}.`);
    return res.json(await work(req, res));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message });
    if (!err.isAnswer) log.error({ err: err.message }, "permissions request failed");
    return res.status(err.isAnswer ? err.status : 500).json({ error: err.isAnswer ? err.message : "The request could not be completed." });
  }
};
const reading = (work) => answer(KETO_READ_URL, "KETO_READ_URL", work);
const writing = (work) => answer(KETO_WRITE_URL, "KETO_WRITE_URL", work);

const audit = (req, action, tuple, payload) =>
  writeAuditLog(req.tenant.email || req.tenant.id, action, "permission", tuple ? `${tuple.namespace}:${tuple.object}#${tuple.relation}` : null, payload, req.tenant.id);

let _health = null;
let _healthAt = 0;
router.get("/api/keto/health", async (_req, res) => {
  if (_health && Date.now() - _healthAt < 30000) return res.json(_health);
  if (!KETO_READ_URL) return res.json({ ok: false, status: "not_configured", writeConfigured: false });
  try {
    const r = await fetchWithTimeout(`${KETO_READ_URL}/health/alive`, {}, 5000);
    _health = { ok: r.ok, read: await r.json(), writeConfigured: Boolean(KETO_WRITE_URL) };
  } catch (err) {
    log.warn({ err: err.message }, "Keto health check failed");
    _health = { ok: false, status: "unreachable", error: "Keto unreachable", writeConfigured: Boolean(KETO_WRITE_URL) };
  }
  _healthAt = Date.now();
  return res.json(_health);
});

const namespaces = async () => (await keto(KETO_READ_URL, "/namespaces"))?.namespaces || [];

router.get("/api/keto/namespaces", reading(async () => ({ namespaces: (await namespaces()).map((ns) => ({ name: typeof ns === "string" ? ns : ns.name })) })));

/** Reads this account's tuples. Without an exact object Keto also returns other accounts' tuples, so skip those here. */
async function listOwn(req, filter, { size = 100, token = "", pages = MAX_SCANNED_PAGES } = {}) {
  const prefix = prefixOf(req);
  const found = [];
  let next = token;
  let scanned = 0;
  do {
    const query = new URLSearchParams({ ...filter, page_size: String(filter.object ? size : SCAN_PAGE), ...(next ? { page_token: next } : {}) });
    const data = await keto(KETO_READ_URL, `/relation-tuples?${query}`);
    found.push(...(data?.relation_tuples || []).filter((t) => isOwn(t, prefix)).map((t) => strip(t, prefix)));
    next = data?.next_page_token || "";
  } while (next && found.length < size && ++scanned < pages);
  return { relation_tuples: found, next_page_token: next };
}

function filterFrom(req) {
  const filter = {};
  for (const key of ["namespace", "object", "relation", "subject_id", "subject_set.namespace", "subject_set.object", "subject_set.relation"]) {
    if (typeof req.query[key] !== "string") continue;
    const value = req.query[key].trim().slice(0, 500);
    if (value || (key === "subject_set.relation" && req.query["subject_set.object"])) filter[key] = key.endsWith("object") ? `${prefixOf(req)}${value}` : value;
  }
  return filter;
}

router.get("/api/keto/relation-tuples", reading((req) => listOwn(req, filterFrom(req), {
  size: Math.min(Math.max(Number.parseInt(req.query.page_size, 10) || 100, 1), 500), token: String(req.query.page_token || ""),
})));

router.get("/api/keto/subject-tuples/:id", reading((req) => listOwn(req, { subject_id: String(req.params.id).slice(0, 500) }, { size: 1000 })));

const check = async (req, tuple) => (await keto(KETO_READ_URL, "/relation-tuples/check", { method: "POST", body: own(tuple, prefixOf(req)) }))?.allowed === true;

router.post("/api/keto/check", reading(async (req) => {
  const tuple = tupleShape.parse(req.body);
  const allowed = await check(req, tuple);
  await audit(req, "keto.permission.check", tuple, { subject_id: tuple.subject_id, subject_set: tuple.subject_set, allowed });
  return { allowed };
}));

router.post("/api/keto/batch-check", reading(async (req) => {
  const { checks } = z.object({ checks: z.array(z.unknown(), "checks must be a list.").min(1, "checks array is required").max(MAX_CHECKS, `Max ${MAX_CHECKS} checks per batch`) }).parse(req.body);
  const results = await Promise.all(checks.map(async (input) => {
    const parsed = tupleShape.safeParse(input);
    if (!parsed.success) return { ...input, allowed: false, error: parsed.error.issues[0].message };
    try {
      return { ...parsed.data, allowed: await check(req, parsed.data) };
    } catch (err) {
      return { ...parsed.data, allowed: false, error: err.message };
    }
  }));
  return { results };
}));

router.get("/api/keto/expand", reading(async (req) => {
  const { namespace, object, relation } = z.object({ namespace: text, object: text, relation: text }).parse(req.query);
  const depth = Math.min(Math.max(Number.parseInt(req.query["max-depth"], 10) || 5, 1), 10);
  const query = new URLSearchParams({ namespace, object: `${prefixOf(req)}${object}`, relation, "max-depth": String(depth) });
  return stripTree(await keto(KETO_READ_URL, `/relation-tuples/expand?${query}`), prefixOf(req));
}));

/** Everyone with a relation to one object, including through groups. */
router.post("/api/keto/who-can-access", reading(async (req) => {
  const { namespace, object } = z.object({ namespace: text, object: text }).parse(req.body);
  const { relation_tuples: tuples, next_page_token } = await listOwn(req, { namespace, object: `${prefixOf(req)}${object}` }, { size: 1000 });
  const access = {};
  for (const { relation, subject_id, subject_set } of tuples) (access[relation] ||= []).push(subject_id ? { subject_id } : { subject_set });
  return { namespace, object, relation_tuples: tuples, access, truncated: Boolean(next_page_token) };
}));

router.put("/api/keto/relation-tuples", adminMiddleware, writing(async (req, res) => {
  const tuple = tupleShape.parse(req.body);
  await keto(KETO_WRITE_URL, "/admin/relation-tuples", { method: "PUT", body: own(tuple, prefixOf(req)) });
  await audit(req, "keto.tuple.create", tuple, tuple);
  trackFeature(req.tenant.id, "keto", "tuple.create");
  res.status(201);
  return tuple;
}));

router.delete("/api/keto/relation-tuples", adminMiddleware, writing(async (req) => {
  const filter = filterFrom(req);
  // Keto deletes everything a filter matches, so an unfinished filter could reach other accounts.
  if (!filter.namespace || !filter.object || !filter.relation || !(filter.subject_id || filter["subject_set.object"])) {
    throw refuse(400, "namespace, object, relation and a subject are required.");
  }
  await keto(KETO_WRITE_URL, `/admin/relation-tuples?${new URLSearchParams(filter)}`, { method: "DELETE" });
  await audit(req, "keto.tuple.delete", { namespace: req.query.namespace, object: req.query.object, relation: req.query.relation }, { ...req.query });
  return { ok: true };
}));

const listOf = (req) => z.object({ tuples: z.array(z.unknown(), "tuples must be a list.").min(1, "tuples must not be empty.").max(MAX_BATCH, `At most ${MAX_BATCH} relationships at a time.`) }).parse(req.body).tuples;
const change = (req, action, tuples) => keto(KETO_WRITE_URL, "/admin/relation-tuples", {
  method: "PATCH", body: tuples.map((tuple) => ({ action, relation_tuple: own(tuple, prefixOf(req)) })),
});

router.post("/api/keto/relation-tuples/batch-delete", adminMiddleware, writing(async (req) => {
  const tuples = listOf(req).map((tuple) => tupleShape.parse(tuple));
  await change(req, "delete", tuples);
  await audit(req, "keto.tuple.batch_delete", null, { count: tuples.length });
  return { deleted: tuples.length };
}));

router.post("/api/keto/relation-tuples/import", adminMiddleware, writing(async (req) => {
  const known = KETO_READ_URL ? new Set((await namespaces()).map((ns) => ns.name || ns)) : null;
  const good = [];
  const errors = [];
  listOf(req).forEach((input, i) => {
    const parsed = tupleShape.safeParse(input);
    const missing = parsed.success && known && [parsed.data.namespace, parsed.data.subject_set?.namespace].find((ns) => ns && !known.has(ns));
    if (!parsed.success) errors.push({ row: i + 1, error: parsed.error.issues[0].message });
    else if (missing) errors.push({ row: i + 1, error: `The namespace ${missing} does not exist in Ory Keto.` });
    else good.push(parsed.data);
  });
  if (good.length) await change(req, "insert", good);
  await audit(req, "keto.tuple.import", null, { imported: good.length, failed: errors.length });
  return { imported: good.length, failed: errors.length, errors };
}));

// ─── OPL Version History ─────────────────────────────────────────────────────

// GET /api/keto/opl-versions — list saved OPL snapshots
router.get("/api/keto/opl-versions", async (req, res) => {
  if (!req.tenant) return res.status(401).json({ error: "Authentication required." });
  try {
    const pool = getPool();
    const name = String(req.query.name || "default");
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const { rows } = await pool.query(
      `SELECT id, name, content, created_by, created_at FROM truss_internal.opl_versions
       WHERE (tenant_id = $1 OR tenant_id IS NULL) AND name = $2
       ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      [req.tenant.id, name, limit, offset]
    );
    const { rows: countRows } = await pool.query(
      `SELECT count(*)::int AS total FROM truss_internal.opl_versions WHERE (tenant_id = $1 OR tenant_id IS NULL) AND name = $2`,
      [req.tenant.id, name]
    );
    return res.json({ versions: rows, total: countRows[0]?.total || 0 });
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to load OPL versions" });
  }
});

// POST /api/keto/opl-versions — save a new OPL snapshot
router.post("/api/keto/opl-versions", adminMiddleware, async (req, res) => {
  if (!req.tenant) return res.status(401).json({ error: "Authentication required." });
  const { name = "default", content } = req.body || {};
  if (!content || typeof content !== "string") return res.status(400).json({ error: "content is required" });
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `INSERT INTO truss_internal.opl_versions (tenant_id, name, content, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id, name, content, created_by, created_at`,
      [req.tenant.id, name, content, req.tenant.id]
    );
    log.info({ tenant: req.tenant.id, name }, "OPL version saved");
    return res.json(rows[0]);
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : "Failed to save OPL version" });
  }
});
