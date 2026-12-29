// Settings of the server (administrators only) and of the person who is signed in.
import express from "express";
import { z } from "zod";
import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { getPool, getPoolForDatabase } from "../lib/state.js";
import { ensureInternalSchema, getSettingsConfig, upsertSettingsKey, writeAuditLog } from "../lib/internal.js";
import { serverAdmin, updateCachedTenant } from "../lib/session.js";
import { assertNotLastAdministrator, getIdentity, refuse, removePerson, withAdminLock } from "../lib/accounts.js";
import { emailStatus, notificationChoices, NOTIFICATIONS, sendEmail } from "../lib/email.js";
import { dataTenantId, ensureTenantDatabase } from "../lib/tenant-db.js";
import { skipSystemTables } from "../lib/backups.js";
import { runPgTool } from "../lib/pg-tools.js";
import { getS3Client } from "../lib/s3.js";
import { addTarFile, endTar } from "../lib/tar.js";
import { assertPublicHost } from "../lib/ssrf.js";
import { encryptValue } from "./connections.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "settings" });

export const router = express.Router();

const MAIL_PORTS = [25, 465, 587, 2465, 2525, 2587];
const SMTP_KEYS = ["smtp_host", "smtp_port", "smtp_user", "smtp_pass", "smtp_from"];
const GENERAL_KEYS = ["project_name", "environment"];
const LOCAL = "local"; // the account used when sign-in is turned off

const answer = (work) => async (req, res) => {
  try {
    if (!req.tenant) throw refuse(401, "Authentication required. Please log in.");
    if (req.tenant.isDemo && req.method !== "GET") throw refuse(403, "Demo mode is read-only.");
    if (!getPool()) throw refuse(503, "DATABASE_URL is not set.");
    await ensureInternalSchema();
    const body = await work(req, res);
    if (!res.headersSent) res.json(body ?? { ok: true });
  } catch (err) {
    const known = err instanceof z.ZodError ? { status: 400, message: err.issues[0].message } : err.isAnswer ? err : null;
    if (!known) log.error({ err: err.message, path: req.path }, "request failed");
    if (res.headersSent) return res.destroy();
    res.status(known?.status || 500).json({ error: known?.message || "The request could not be completed." });
  }
};

const audit = (req, action, payload = {}) => writeAuditLog(req.tenant.email || req.tenant.id, action, "settings", null, payload, req.tenant.id);
const clearServerKeys = (keys) => getPool().query(`delete from truss_internal.billing_config where tenant_id is null and key = any($1)`, [keys]);

// ─── General and email ───

const generalOf = (saved) => ({ project_name: saved.project_name || "", environment: saved.environment || "production" });

router.get("/api/settings/general", answer(async () => generalOf(await getSettingsConfig(null))));

router.get("/api/settings/dashboard-config", answer(async (req) => {
  const saved = await getSettingsConfig(null);
  const general = generalOf(saved);
  if (!req.tenant.isAdmin || req.tenant.isDemo) return { general };
  const { smtp_host = "", smtp_port = "", smtp_user = "", smtp_from = "" } = saved;
  return { general, smtp: { smtp_host, smtp_port, smtp_user, smtp_from, smtp_pass_set: Boolean(saved.smtp_pass) }, email: await emailStatus() };
}));

router.post("/api/settings/general", serverAdmin, answer(async (req) => {
  const body = z.object({
    project_name: z.string().trim().max(60, "The app name can have at most 60 characters.").regex(/^[^\p{Cc}<>]*$/u, "The app name contains characters that are not allowed."),
    environment: z.enum(["development", "staging", "production"], "environment must be development, staging or production."),
  }).parse(req.body);
  for (const key of GENERAL_KEYS) await upsertSettingsKey(key, body[key]);
  await audit(req, "admin.settings.general", body);
  return { ok: true, ...body };
}));

router.post("/api/settings/smtp", serverAdmin, answer(async (req) => {
  if ((process.env.SMTP_HOST || "").trim()) throw refuse(409, "Email is set by the SMTP_HOST variable on this server. Change it there.");
  const line = (max) => z.string().trim().max(max, "This value is too long.").regex(/^[^\p{Cc}]*$/u, "This value contains characters that are not allowed.");
  const body = z.object({
    smtp_host: line(253), smtp_port: z.coerce.number().refine((p) => MAIL_PORTS.includes(p), `The port must be one of ${MAIL_PORTS.join(", ")}.`),
    smtp_user: line(254).default(""), smtp_pass: z.string().max(500, "This value is too long.").default(""),
    smtp_from: z.union([z.literal(""), z.email("The from address must be an email address.")]).default(""),
  }).parse(req.body);
  if (!body.smtp_host) {
    await clearServerKeys(SMTP_KEYS);
    await audit(req, "admin.settings.smtp", { host: null });
    return { ok: true, configured: false };
  }
  await assertPublicHost(body.smtp_host).catch((err) => {
    throw refuse(400, /private/.test(err.message)
      ? "This mail server is inside a private network. Set it with the SMTP_HOST variable on the server instead."
      : "This mail server was not found.");
  });
  const saved = await getSettingsConfig(null);
  const sameServer = saved.smtp_host === body.smtp_host && Number(saved.smtp_port) === body.smtp_port && (saved.smtp_user || "") === body.smtp_user;
  // A saved password must not be sent to another server than the one it was typed in for.
  if (body.smtp_user && !body.smtp_pass && !(sameServer && saved.smtp_pass)) throw refuse(400, "Enter the password for this mail server.");
  const values = { ...body, smtp_from: body.smtp_from || (z.email().safeParse(body.smtp_user).success ? body.smtp_user : "") };
  if (!values.smtp_from) throw refuse(400, "Enter the address emails are sent from.");
  if (body.smtp_pass) values.smtp_pass = encryptValue(body.smtp_pass);
  else delete values.smtp_pass;
  if (!body.smtp_user) { delete values.smtp_pass; await clearServerKeys(["smtp_pass"]); }
  for (const [key, value] of Object.entries(values)) await upsertSettingsKey(key, value);
  await audit(req, "admin.settings.smtp", { host: body.smtp_host, port: body.smtp_port });
  return { ok: true, configured: true };
}));

// Always to the administrator's own address, so the server cannot be used to mail strangers.
router.post("/api/settings/test-email", serverAdmin, answer(async (req) => {
  if (!req.tenant.email?.includes("@") || req.tenant.id === LOCAL) throw refuse(409, "Your account has no email address to send a test to.");
  if (!(await emailStatus()).configured) throw refuse(503, "Email is not set up yet. Save the SMTP details first.");
  const text = "This is a test email. Your mail settings work.";
  const sent = await sendEmail({ to: req.tenant.email, subject: "Test email", text, html: `<p>${text}</p>` });
  if (!sent.success) throw refuse(502, `The email could not be sent: ${sent.error}`);
  await audit(req, "admin.settings.test_email");
  return { ok: true, message: `Sent to ${req.tenant.email}.` };
}));

// ─── The person who is signed in ───

router.get("/api/settings/notifications", answer(async (req) => ({ prefs: await notificationChoices(req.tenant.id), email: (await emailStatus()).configured })));

router.post("/api/settings/notifications", answer(async (req) => {
  const shape = Object.fromEntries(Object.keys(NOTIFICATIONS).map((k) => [k, z.boolean()]));
  const { prefs } = z.object({ prefs: z.object(shape) }, "prefs must say true or false for security and team.").parse(req.body);
  await upsertSettingsKey("notifications", JSON.stringify(prefs), req.tenant.id);
  return { ok: true, prefs };
}));

router.patch("/api/settings/profile", answer(async (req) => {
  const { display_name } = z.object({
    display_name: z.string().trim().min(1, "Enter a name.").max(80, "The name can have at most 80 characters.").regex(/^[^\p{Cc}<>]*$/u, "The name contains characters that are not allowed."),
  }).parse(req.body);
  await getPool().query(`update truss_internal.tenants set display_name = $2, updated_at = now() where id = $1`, [req.tenant.id, display_name]);
  updateCachedTenant(req.tenant.id, { displayName: display_name });
  return { ok: true, display_name };
}));

// ─── Data export ───

/** The projects and buckets of the active organization. Only its owner and admins may take a copy. */
async function exportScope(req) {
  if (req.tenant.isDemo) throw refuse(403, "Demo mode is read-only.");
  if (req.orgFailed) throw refuse(503, "Database not available. Please try again.");
  if (req.org && !["owner", "admin"].includes(req.org.role)) throw refuse(403, "Only an owner or admin of the organization can export its data.");
  const { rows: projects } = await getPool().query(
    `select id, name, slug, bucket_name, created_at from truss_internal.projects where status <> 'deleted' and ${req.org ? "org_id = $1" : "tenant_id = $1 and org_id is null"} order by created_at`,
    [req.org?.id || req.tenant.id]);
  return { projects, buckets: [...new Set(projects.map((p) => p.bucket_name).filter(Boolean))] };
}

/** The active organization's own database, or null when everyone shares the main one. */
async function ownDatabase(req) {
  const dbName = await ensureTenantDatabase(await dataTenantId(req.tenant.id, req.org?.id));
  if (!dbName && !req.tenant.isAdmin) throw refuse(403, "This server keeps everyone's data in one database, so only an administrator can export it.");
  return dbName;
}

async function* objectsIn(bucket) {
  let token;
  do {
    const listed = await getS3Client().send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })).catch((err) => {
      if (err.name === "NoSuchBucket") return {};
      throw err;
    });
    yield* listed.Contents || [];
    token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (token);
}

const readable = (bytes) => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1) : 0;
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
};

const MAX_COUNTED = 20_000;

router.get("/api/settings/export-sizes", answer(async (req) => {
  const { buckets } = await exportScope(req);
  const database = await ownDatabase(req).then(async (dbName) => {
    const { rows: [{ size }] } = await (dbName ? getPoolForDatabase(dbName) : getPool()).query(`select pg_database_size(current_database())::float8 as size`);
    return readable(size);
  }).catch((err) => { if (err.isAnswer) return "Administrators only"; throw err; });
  let [bytes, files] = [0, 0];
  let storage;
  try {
    count: for (const bucket of buckets) {
      for await (const object of objectsIn(bucket)) {
        bytes += object.Size || 0;
        if (++files >= MAX_COUNTED) break count;
      }
    }
    storage = `${files}${files >= MAX_COUNTED ? "+" : ""} files, ${readable(bytes)}${files >= MAX_COUNTED ? "+" : ""}`;
  } catch (err) {
    log.warn({ err: err.message }, "could not measure storage");
    storage = "Storage is not available";
  }
  return { sizes: { database, storage } };
}));

async function exportDatabase(req, res) {
  const dbName = await ownDatabase(req);
  const { rows: [{ main }] } = await getPool().query("select current_database() as main");
  const options = dbName ? [] : await skipSystemTables(getPool());
  res.set({ "Content-Type": "application/sql", "Content-Disposition": `attachment; filename="truss-database.sql"` });
  await runPgTool("pg_dump", getPool(), dbName || main, ["-F", "p", "--no-owner", "--no-publications", "--no-subscriptions", ...options], res);
  res.end();
}

async function exportStorage(req, res, { buckets }) {
  const client = getS3Client();
  // Ask for the first page before answering, so a storage outage is still a clear error.
  if (buckets.length) await objectsIn(buckets[0]).next();
  res.set({ "Content-Type": "application/x-tar", "Content-Disposition": `attachment; filename="truss-storage.tar"` });
  for (const bucket of buckets) {
    for await (const { Key } of objectsIn(bucket)) {
      if (Key.endsWith("/")) continue;
      const file = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
      const name = Key.split("/").map((part) => (part === ".." || part === "." ? "_" : part)).join("/").replace(/^\/+/, "");
      await addTarFile(res, `${bucket}/${name}`, file.ContentLength, file.Body);
    }
  }
  endTar(res);
}

/** Only the fields named here. Secrets, tokens, keys and full webhook addresses stay on the server. */
async function exportConfig(req, res, { projects }) {
  const pool = getPool();
  const { rows: queries } = await pool.query(`select * from truss_internal.saved_queries where tenant_id = $1`, [req.tenant.id]);
  const { rows: webhooks } = await pool.query(`select * from truss_internal.webhooks where tenant_id = $1`, [req.tenant.id]);
  const { rows: schedule } = await pool.query(`select value from truss_internal.billing_config where key = 'backup_schedule' and tenant_id = $1`, [req.tenant.id]);
  const host = (url) => { try { return new URL(url).origin; } catch { return null; } };
  const { enabled, frequency, hour, retention_days } = JSON.parse(schedule[0]?.value || "{}");
  res.set("Content-Disposition", `attachment; filename="truss-config.json"`);
  return {
    exported_at: new Date().toISOString(),
    general: generalOf(await getSettingsConfig(null)),
    organization: req.org ? { name: req.org.name, slug: req.org.slug } : null,
    notifications: await notificationChoices(req.tenant.id),
    backup_schedule: schedule.length ? { enabled, frequency, hour, retention_days } : null,
    projects: projects.map(({ name, slug, bucket_name, created_at }) => ({ name, slug, bucket_name, created_at })),
    saved_queries: queries.map(({ name, sql_text, tags, created_at }) => ({ name, sql: sql_text, tags, created_at })),
    webhooks: webhooks.map((w) => ({ name: w.name, server: host(w.url), schema: w.table_schema, table: w.table_name, events: w.events, active: w.active })),
  };
}

const EXPORTS = { database: exportDatabase, storage: exportStorage, config: exportConfig };
const MAX_EXPORTS = 2;
let running = 0;

router.post("/api/settings/export", answer(async (req, res) => {
  const { type } = z.object({ type: z.enum(Object.keys(EXPORTS), `type must be ${Object.keys(EXPORTS).join(", ")}.`) }).parse(req.body);
  const scope = await exportScope(req);
  if (running >= MAX_EXPORTS) throw refuse(429, "Other exports are running. Please try again in a few minutes.");
  running += 1;
  try {
    const body = await EXPORTS[type](req, res, scope).catch((err) => {
      if (res.headersSent || err.isAnswer) throw err;
      res.removeHeader("Content-Disposition");
      log.error({ err: err.message, type }, "export failed");
      throw refuse(502, type === "storage" ? "The storage service cannot be reached." : "The export failed. The server log says why.");
    });
    await audit(req, "data.export", { type });
    return body;
  } finally {
    running -= 1;
  }
}));

// ─── Danger zone ───

// Entries about administering the server stay, so an administrator cannot hide what they did to others.
router.post("/api/settings/danger/clear-audit-logs", answer(async (req) => {
  const { rowCount } = await getPool().query(`delete from truss_internal.audit_logs where tenant_id = $1 and action not like 'admin.%' and action <> 'audit_logs.clear'`, [req.tenant.id]);
  await audit(req, "audit_logs.clear", { removed: rowCount });
  return { ok: true, removed: rowCount };
}));

router.post("/api/settings/danger/clear-saved-queries", answer(async (req) => {
  const { rowCount } = await getPool().query(`delete from truss_internal.saved_queries where tenant_id = $1`, [req.tenant.id]);
  await audit(req, "saved_queries.clear", { removed: rowCount });
  return { ok: true, removed: rowCount };
}));

router.post("/api/settings/danger/reset-settings", answer(async (req) => {
  await getPool().query(`delete from truss_internal.billing_config where key = 'notifications' and tenant_id = $1`, [req.tenant.id]);
  await audit(req, "settings.reset");
}));

router.post("/api/settings/danger/reset-server-settings", serverAdmin, answer(async (req) => {
  await clearServerKeys([...GENERAL_KEYS, ...SMTP_KEYS, "email_templates"]);
  await audit(req, "admin.settings.reset");
}));

router.post("/api/settings/danger/delete-account", answer(async (req) => {
  if (req.tenant.id === LOCAL) throw refuse(409, "Sign-in is turned off on this server, so there is no account to delete.");
  const { confirm_email } = z.object({ confirm_email: z.string({ error: "Type your email address to confirm." }) }).parse(req.body);
  if (!req.tenant.email || confirm_email.trim().toLowerCase() !== req.tenant.email.toLowerCase()) throw refuse(400, "The email address does not match.");
  await withAdminLock(async () => {
    const identity = await getIdentity(req.tenant.identityId).catch((err) => {
      throw refuse(503, err.status === 404 ? "Your account was not found in the sign-in service." : "The sign-in service cannot be reached. Please try again.");
    });
    await assertNotLastAdministrator(identity);
    await removePerson(identity.id);
  });
  await writeAuditLog("system", "admin.user.deleted_own_account", "user", req.tenant.identityId, {}, req.tenant.id);
}));
