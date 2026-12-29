// People, sessions and sign-in settings of the whole server. Every route here is for server administrators only.
import express from "express";
import { z } from "zod";
import { getPool, KRATOS_IDENTITY_SCHEMA_ID, KRATOS_PUBLIC_URL } from "../lib/state.js";
import { ensureInternalSchema, writeAuditLog } from "../lib/internal.js";
import { kratosAdminRequest, parseLinkHeader } from "../lib/kratos.js";
import {
  administratorsAmong, assertCanCutOff, endSessions, getIdentity, identityPages,
  patchIdentity, refuse, removePerson, setAdministrator, setIdentityState, withAdminLock,
} from "../lib/accounts.js";
import { adminIdentityIds } from "../lib/admin.js";
import { forgetIdentity, serverAdmin, sessionTokenOf } from "../lib/session.js";
import { csvCell } from "../lib/helpers.js";
import { emailStatus, PUBLIC_URL, sendNotice } from "../lib/email.js";
import { cleanTemplates, resetTemplates, saveTemplates, sendTemplate, templatesForEditing } from "../lib/mail-templates.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "auth-admin" });

export const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BATCH = 100;
const MAX_IMPORT = 500;
const MIN_PASSWORD = 8;

const email = z.string().trim().toLowerCase().max(254).pipe(z.email("A valid email address is required."));
const password = z.string().min(MIN_PASSWORD, `The password must have at least ${MIN_PASSWORD} characters.`).max(128, "The password is too long.");
const metadata = z.record(z.string(), z.unknown()).nullable();

/** Runs a handler and turns what went wrong into a clear answer. */
const answer = (work) => async (req, res) => {
  try {
    if (!getPool()) throw refuse(503, "DATABASE_URL is not set.");
    await ensureInternalSchema();
    const body = await work(req, res);
    if (!res.headersSent) res.json(body ?? { ok: true });
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const { status, message } = explain(err);
    if (status >= 500) log.error({ err: err.message, path: req.path }, "request failed");
    res.status(status).json({ error: message });
  }
};

function explain(err) {
  if (err instanceof z.ZodError) return { status: 400, message: err.issues[0].message };
  if (err.isAnswer) return { status: err.status, message: err.message };
  if (err.status === 404) return { status: 404, message: "Not found. It may have been removed already." };
  if (err.status === 409) return { status: 409, message: "An account with this email address already exists." };
  if (err.status >= 400 && err.status < 500) return { status: 400, message: err.message };
  if (/not configured/.test(err.message)) return { status: 503, message: "The sign-in service (Ory Kratos) is not set up. Set KRATOS_ADMIN_URL." };
  if (err.status >= 500 || err.name === "AbortError" || /fetch failed|timed? ?out/i.test(err.message)) {
    return { status: 503, message: "The sign-in service (Ory Kratos) cannot be reached. Please try again." };
  }
  return { status: 500, message: "The request could not be completed." };
}

const idOf = (req) => {
  if (!UUID.test(req.params.id)) throw refuse(404, "Not found. It may have been removed already.");
  return req.params.id;
};

const emailOf = (identity) => identity?.traits?.email || identity?.traits?.username || "";

const audit = (req, action, identity, payload = {}) =>
  writeAuditLog(req.tenant.email || req.tenant.id, `admin.${action}`, "user", identity?.id || null, { email: emailOf(identity) || undefined, ...payload }, req.tenant.id);

// These notices are always sent, whatever the person chose under Notifications.
function tell(identity, subject, lines) {
  if (!emailOf(identity).includes("@")) return;
  emailStatus().then(({ configured }) => configured && sendNotice(emailOf(identity), subject, lines)).catch(() => {});
}

/** What the console may see of an identity. Never credentials, only which kinds exist. */
function shown(identity, admins) {
  const { id, schema_id, state, traits, metadata_public, metadata_admin, verifiable_addresses, recovery_addresses, created_at, updated_at } = identity;
  return {
    id, schema_id, state, traits, metadata_public, metadata_admin, verifiable_addresses, recovery_addresses, created_at, updated_at,
    is_admin: admins.has(id),
    sign_in_methods: Object.entries(identity.credentials || {}).filter(([, c]) => c.identifiers?.length).map(([type]) => type),
  };
}

const shownSession = ({ id, active, expires_at, authenticated_at, issued_at, authenticator_assurance_level, devices, identity }) => ({
  id, active, expires_at, authenticated_at, issued_at, authenticator_assurance_level,
  devices: (devices || []).map(({ ip_address, user_agent }) => ({ ip_address, user_agent })),
  ...(identity ? { identity: { id: identity.id, state: identity.state, traits: identity.traits } } : {}),
});

async function page(path, req, query) {
  const size = Math.min(Math.max(Number(req.query.page_size) || 50, 1), 250);
  query.set("page_size", String(size));
  if (req.query.page_token) query.set("page_token", String(req.query.page_token));
  const { data, headers } = await kratosAdminRequest(`${path}?${query}`, { includeHeaders: true });
  const tokens = parseLinkHeader(headers.get("link"));
  return { rows: data || [], next_page_token: tokens.next, prev_page_token: tokens.prev };
}

// ─── People: list, create, change, remove ───

router.get("/api/auth/identities", serverAdmin, answer(async (req) => {
  const search = String(req.query.search || "").trim().slice(0, 254);
  const { rows, ...tokens } = await page("/admin/identities", req, new URLSearchParams(search ? { preview_credentials_identifier_similar: search } : {}));
  const admins = await administratorsAmong(rows);
  return { identities: rows.map((i) => shown(i, admins)), ...tokens };
}));

const createIdentity = (address, secret) => kratosAdminRequest("/admin/identities", {
  method: "POST",
  body: { schema_id: KRATOS_IDENTITY_SCHEMA_ID, state: "active", traits: { email: address }, ...(secret ? { credentials: { password: { config: { password: secret } } } } : {}) },
});

router.post("/api/auth/identities", serverAdmin, answer(async (req, res) => {
  const body = z.object({ email, password }).parse(req.body);
  const identity = await createIdentity(body.email, body.password);
  await audit(req, "user.create", identity);
  res.status(201);
  return { identity: shown(identity, new Set()), mode: "admin_api" };
}));

router.get("/api/auth/identities/:id", serverAdmin, answer(async (req) => {
  const identity = await getIdentity(idOf(req));
  const sessions = await kratosAdminRequest(`/admin/identities/${identity.id}/sessions?active=true&page_size=100`).catch((err) => {
    if (err.status === 404) return [];
    throw err;
  });
  return { identity: shown(identity, await administratorsAmong([identity])), sessions: (sessions || []).map(shownSession) };
}));

async function deactivate(req, identity, banned) {
  await withAdminLock(async () => {
    await assertCanCutOff(identity, req.tenant.identityId);
    const { banned: _b, banned_at: _a, banned_by: _c, ...rest } = identity.metadata_admin || {};
    await setIdentityState(identity, "inactive", banned ? { ...rest, banned: true, banned_at: new Date().toISOString(), banned_by: req.tenant.email } : identity.metadata_admin);
  });
  if (banned) tell(identity, "Your account has been suspended", ["An administrator suspended your account.", "If you think this is a mistake, contact your administrator."]);
}

async function activate(identity) {
  const { banned: _b, banned_at: _a, banned_by: _c, ...rest } = identity.metadata_admin || {};
  await setIdentityState(identity, "active", rest);
}

const remove = (req, identity) => withAdminLock(async () => {
  await assertCanCutOff(identity, req.tenant.identityId);
  await removePerson(identity.id);
});

router.delete("/api/auth/identities/:id", serverAdmin, answer(async (req) => {
  const identity = await getIdentity(idOf(req));
  await remove(req, identity);
  await audit(req, "user.delete", identity);
}));

router.patch("/api/auth/identities/:id/state", serverAdmin, answer(async (req) => {
  const { state } = z.object({ state: z.enum(["active", "inactive"], "state must be active or inactive.") }).parse(req.body);
  const identity = await getIdentity(idOf(req));
  if (state === "active") await activate(identity);
  else await deactivate(req, identity, false);
  await audit(req, state === "active" ? "user.activate" : "user.deactivate", identity);
}));

router.post("/api/auth/identities/:id/ban", serverAdmin, answer(async (req) => {
  const identity = await getIdentity(idOf(req));
  await deactivate(req, identity, true);
  await audit(req, "user.ban", identity);
}));

router.post("/api/auth/identities/:id/unban", serverAdmin, answer(async (req) => {
  const identity = await getIdentity(idOf(req));
  await activate(identity);
  await audit(req, "user.unban", identity);
}));

router.post("/api/auth/identities/batch-action", serverAdmin, answer(async (req) => {
  const { ids, action } = z.object({
    ids: z.array(z.string().regex(UUID, "Not a valid user id.")).min(1, "Choose at least one user.").max(MAX_BATCH, `At most ${MAX_BATCH} users at a time.`),
    action: z.enum(["activate", "deactivate", "delete"], "action must be activate, deactivate or delete."),
  }).parse(req.body);
  const errors = [];
  for (const id of new Set(ids)) {
    try {
      const identity = await getIdentity(id);
      if (action === "activate") await activate(identity);
      else if (action === "deactivate") await deactivate(req, identity, false);
      else await remove(req, identity);
      await audit(req, `user.${action}`, identity);
    } catch (err) {
      errors.push({ id, error: explain(err).message });
    }
  }
  const total = new Set(ids).size;
  return { success: total - errors.length, failed: errors.length, errors };
}));

router.put("/api/auth/identities/:id/metadata", serverAdmin, answer(async (req) => {
  const body = z.object({ metadata_public: metadata.optional(), metadata_admin: metadata.optional() }, "Metadata must be a JSON object.").parse(req.body);
  const identity = await getIdentity(idOf(req));
  // Administrator rights and bans live in the metadata, but have their own buttons with their own checks.
  if (body.metadata_public !== undefined && (body.metadata_public?.truss_admin ?? null) !== (identity.metadata_public?.truss_admin ?? null)) {
    throw refuse(400, "Administrator rights (truss_admin) cannot be changed here. Use Make administrator or Remove administrator.");
  }
  if (body.metadata_admin !== undefined && (body.metadata_admin?.banned ?? null) !== (identity.metadata_admin?.banned ?? null)) {
    throw refuse(400, "A ban cannot be changed here. Use Ban or Unban.");
  }
  const operations = ["metadata_public", "metadata_admin"].filter((k) => body[k] !== undefined).map((k) => ({ op: "add", path: `/${k}`, value: body[k] || {} }));
  if (!operations.length) throw refuse(400, "metadata_public or metadata_admin is required.");
  await patchIdentity(identity.id, operations);
  await audit(req, "user.metadata", identity);
}));

router.put("/api/auth/identities/:id/administrator", serverAdmin, answer(async (req) => {
  const { administrator } = z.object({ administrator: z.boolean("administrator must be true or false.") }).parse(req.body);
  const identity = await getIdentity(idOf(req));
  if (administrator) {
    if (identity.state !== "active") throw refuse(409, "Activate this account first.");
    await setAdministrator(identity, true);
  } else {
    if (adminIdentityIds().includes(identity.id)) throw refuse(409, "This administrator is set by TRUSS_ADMIN_IDENTITY_IDS on the server. Remove the id there.");
    await withAdminLock(async () => {
      await assertCanCutOff(identity, req.tenant.identityId);
      await setAdministrator(identity, false);
    });
  }
  await audit(req, administrator ? "user.grant_admin" : "user.remove_admin", identity);
}));

// ─── Passwords, recovery and verification ───

router.post("/api/auth/identities/:id/reset-password", serverAdmin, answer(async (req) => {
  const body = z.object({ password }).parse(req.body);
  const identity = await getIdentity(idOf(req));
  const { schema_id, state, traits, metadata_public, metadata_admin } = identity;
  await kratosAdminRequest(`/admin/identities/${identity.id}`, {
    method: "PUT",
    body: { schema_id, state, traits, metadata_public, metadata_admin, credentials: { password: { config: { password: body.password } } } },
  });
  // Keep the administrator's own session when they reset their own password.
  if (identity.id !== req.tenant.identityId) await endSessions(identity.id);
  tell(identity, "Your password was changed", ["An administrator set a new password for your account.", "If you did not expect this, contact your administrator."]);
  await audit(req, "user.reset_password", identity);
}));

/** A one-time code for the console's own "reset your password" page. */
async function recoveryCode(identity) {
  if (identity.state !== "active") throw refuse(409, "This account is not active, so its password cannot be recovered. Activate it first.");
  const made = await kratosAdminRequest("/admin/recovery/code", { method: "POST", body: { identity_id: identity.id, expires_in: "1h" } });
  const flow = new URL(made.recovery_link).searchParams.get("flow");
  return { recovery_link: `${PUBLIC_URL}/recovery?flow=${flow}`, recovery_code: made.recovery_code, expires_at: made.expires_at };
}

router.post("/api/auth/identities/:id/create-recovery-link", serverAdmin, answer(async (req, res) => {
  const identity = await getIdentity(idOf(req));
  const made = await recoveryCode(identity);
  await audit(req, "user.recovery_link", identity);
  res.set("Cache-Control", "no-store");
  return made;
}));

const requireEmail = async () => {
  const { configured } = await emailStatus();
  if (!configured) throw refuse(503, "Email is not set up on this server. Add SMTP details under Settings, General.");
};

router.post("/api/auth/identities/:id/send-recovery", serverAdmin, answer(async (req) => {
  await requireEmail();
  const identity = await getIdentity(idOf(req));
  const to = emailOf(identity);
  if (!to) throw refuse(409, "This account has no email address.");
  const { recovery_link, recovery_code } = await recoveryCode(identity);
  const sent = await sendTemplate("recovery_code", to, { code: recovery_code, link: recovery_link });
  if (!sent.success) throw refuse(502, `The email could not be sent: ${sent.error}`);
  await audit(req, "user.send_recovery", identity);
  return { ok: true, message: `Recovery email sent to ${to}.` };
}));

router.post("/api/auth/identities/:id/send-verification", serverAdmin, answer(async (req) => {
  await requireEmail();
  const { kratosUsesTemplates } = await emailStatus();
  if (!kratosUsesTemplates) throw refuse(503, "Verification emails need Ory Kratos to send through Truss. Update your Compose file or Helm chart.");
  const identity = await getIdentity(idOf(req));
  const address = identity.verifiable_addresses?.find((a) => a.via === "email");
  if (!address) throw refuse(409, "This account has no email address to verify.");
  if (address.verified) throw refuse(409, "This email address is already verified.");
  const start = await fetch(`${KRATOS_PUBLIC_URL}/self-service/verification/api`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!start.ok) throw refuse(409, "Email verification is turned off in Ory Kratos.");
  const flow = await start.json();
  const sent = await fetch(`${KRATOS_PUBLIC_URL}/self-service/verification?flow=${flow.id}`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ method: "code", email: address.value }), signal: AbortSignal.timeout(8000),
  });
  if (!sent.ok) throw refuse(502, "Ory Kratos did not accept the request to send a verification email.");
  await audit(req, "user.send_verification", identity);
  return { ok: true, message: `Verification email requested for ${address.value}.` };
}));

// ─── Import and export ───

router.post("/api/auth/users/import", serverAdmin, answer(async (req) => {
  const { users } = z.object({
    users: z.array(z.unknown()).min(1, "No users to import.").max(MAX_IMPORT, `At most ${MAX_IMPORT} users at a time.`),
  }, "users must be a list.").parse(req.body);
  const results = [];
  // Only these two fields are used, so a file cannot make administrators or change anything else.
  const row = z.object({ email, password: password.optional() });
  for (const [index, user] of users.entries()) {
    const parsed = row.safeParse(user);
    const address = String(user?.email ?? "").slice(0, 254);
    if (!parsed.success) { results.push({ row: index + 1, email: address, error: parsed.error.issues[0].message }); continue; }
    try {
      const identity = await createIdentity(parsed.data.email, parsed.data.password);
      results.push({ row: index + 1, email: parsed.data.email, id: identity.id });
    } catch (err) {
      const told = explain(err);
      if (told.status === 503) throw err;
      results.push({ row: index + 1, email: address, error: told.message });
    }
  }
  const errors = results.filter((r) => r.error);
  const imported = results.length - errors.length;
  await writeAuditLog(req.tenant.email || req.tenant.id, "admin.user.import", "user", null, { imported, failed: errors.length }, req.tenant.id);
  return { imported, failed: errors.length, errors, results };
}));

const EXPORT_FIELDS = ["id", "email", "state", "email_verified", "created_at", "updated_at"];
const exported = (i) => ({
  id: i.id, email: emailOf(i), state: i.state, email_verified: Boolean(i.verifiable_addresses?.some((a) => a.verified)),
  created_at: i.created_at, updated_at: i.updated_at,
});

router.get("/api/auth/users/export", serverAdmin, answer(async (req, res) => {
  const csv = req.query.format !== "json";
  let count = 0;
  for await (const identities of identityPages()) {
    if (!res.headersSent) {
      res.set("Content-Type", csv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename="truss-users.${csv ? "csv" : "json"}"`);
      res.write(csv ? `${EXPORT_FIELDS.join(",")}\n` : "[");
    }
    for (const identity of identities) {
      const row = exported(identity);
      res.write(csv ? `${EXPORT_FIELDS.map((f) => csvCell(row[f])).join(",")}\n` : `${count ? "," : ""}${JSON.stringify(row)}`);
      count += 1;
    }
  }
  res.end(csv ? "" : "]");
  await writeAuditLog(req.tenant.email || req.tenant.id, "admin.user.export", "user", null, { count, format: csv ? "csv" : "json" }, req.tenant.id);
}));

// ─── Sessions and sign-in history ───

router.get("/api/auth/sessions", serverAdmin, answer(async (req) => {
  const { rows, ...tokens } = await page("/admin/sessions", req, new URLSearchParams([["active", "true"], ["expand", "identity"], ["expand", "devices"]]));
  return { sessions: rows.map(shownSession), ...tokens };
}));

router.delete("/api/auth/sessions/:id", serverAdmin, answer(async (req) => {
  const session = await kratosAdminRequest(`/admin/sessions/${idOf(req)}?expand=identity`);
  await kratosAdminRequest(`/admin/sessions/${session.id}`, { method: "DELETE" });
  forgetIdentity(session.identity?.id);
  await audit(req, "session.revoke", session.identity, { session: session.id });
}));

router.patch("/api/auth/sessions/:id/extend", serverAdmin, answer(async (req) => {
  const session = await kratosAdminRequest(`/admin/sessions/${idOf(req)}/extend`, { method: "PATCH" });
  await audit(req, "session.extend", session?.identity, { session: req.params.id });
  return { ok: true, expires_at: session?.expires_at };
}));

router.delete("/api/auth/identities/:id/sessions", serverAdmin, answer(async (req) => {
  const identity = await getIdentity(idOf(req));
  await endSessions(identity.id);
  tell(identity, "You were signed out", ["An administrator ended all your sessions. Sign in again to continue."]);
  await audit(req, "session.revoke_all", identity);
}));

const HISTORY = `from truss_internal.login_history h left join truss_internal.tenants t on t.identity_id = h.identity_id`;

router.get("/api/auth/login-history", serverAdmin, answer(async (req) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);
  const success = { true: true, false: false }[req.query.success] ?? null;
  const { rows: logins } = await getPool().query(
    `select h.id, h.identity_id, t.email, h.ip_address, h.user_agent, h.success, h.created_at ${HISTORY}
     where ($1::boolean is null or h.success = $1) order by h.created_at desc, h.id desc limit $2 offset $3`, [success, limit, offset]);
  const { rows: [{ total }] } = await getPool().query(`select count(*)::int as total from truss_internal.login_history where ($1::boolean is null or success = $1)`, [success]);
  return { logins, total, limit, offset };
}));

const COUNT_PAGES = 40;
let counted = { at: 0, identities: 0, more: false };

/** Ory Kratos has no count, so page through and remember the answer for a minute. */
async function countIdentities() {
  if (Date.now() - counted.at < 60_000) return counted;
  let [identities, pages, more] = [0, 0, false];
  for await (const page of identityPages()) {
    identities += page.length;
    if (++pages >= COUNT_PAGES) { more = true; break; }
  }
  counted = { at: Date.now(), identities, more };
  return counted;
}

router.get("/api/auth/stats", serverAdmin, answer(async () => {
  const { rows: [totals] } = await getPool().query(
    `select count(*) filter (where success and created_at > now() - interval '24 hours')::int as logins_24h,
            count(*) filter (where success)::int as logins_7d,
            count(*) filter (where not success and created_at > now() - interval '24 hours')::int as failed_logins_24h
     from truss_internal.login_history where created_at > now() - interval '7 days'`);
  const { rows: recent_logins } = await getPool().query(`select t.email, h.ip_address, h.user_agent, h.success, h.created_at ${HISTORY} order by h.created_at desc limit 5`);
  const { identities, more } = await countIdentities();
  return { ...totals, recent_logins, identities, more_identities: more };
}));

// ─── What Ory Kratos is set up to do ───

const flow = async (path, token) => {
  const res = await fetch(`${KRATOS_PUBLIC_URL}/self-service/${path}/api`, {
    headers: { accept: "application/json", ...(token ? { "x-session-token": token } : {}) }, signal: AbortSignal.timeout(8000),
  });
  if (res.status >= 500) throw Object.assign(new Error("fetch failed"), { status: res.status });
  return res.ok ? res.json() : null;
};
const groups = (f) => new Set((f?.ui?.nodes || []).map((n) => n.group));
const socialIds = (f) => (f?.ui?.nodes || []).filter((n) => n.group === "oidc" && n.attributes?.name === "provider").map((n) => String(n.attributes.value));

router.get("/api/auth/security-config", serverAdmin, answer(async (req) => {
  if (!KRATOS_PUBLIC_URL) throw refuse(503, "The sign-in service (Ory Kratos) is not set up. Set KRATOS_PUBLIC_URL.");
  const token = sessionTokenOf(req);
  const [login, registration, recovery, verification, settings, whoami] = await Promise.all([
    flow("login"), flow("registration"), flow("recovery"), flow("verification"), token ? flow("settings", token) : null,
    token ? fetch(`${KRATOS_PUBLIC_URL}/sessions/whoami`, { headers: { "x-session-token": token }, signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)) : null,
  ]);
  const signIn = groups(login);
  const own = groups(settings);
  const hours = whoami ? Math.round((new Date(whoami.expires_at) - new Date(whoami.issued_at)) / 3_600_000) : null;
  // Second steps only show in a person's own settings, so without those the answer is null (not known).
  const second = (name) => ({ enabled: settings ? own.has(name) : null });
  return {
    password: { enabled: signIn.has("password") },
    code: { enabled: signIn.has("code") },
    passkey: { enabled: signIn.has("passkey") || own.has("passkey") },
    totp: second("totp"), webauthn: second("webauthn"), lookup_secret: second("lookup_secret"),
    oidc: { enabled: signIn.has("oidc"), providers: socialIds(login) },
    session: { lifespan: hours ? `${hours}h` : null },
    registration: { enabled: Boolean(registration) },
    recovery: { enabled: Boolean(recovery) },
    verification: { enabled: Boolean(verification) },
  };
}));

const PROVIDERS = [
  ["google", "Google"], ["github", "GitHub"], ["discord", "Discord"], ["apple", "Apple"], ["microsoft", "Microsoft"], ["slack", "Slack"],
  ["gitlab", "GitLab"], ["facebook", "Facebook"], ["linkedin", "LinkedIn"], ["spotify", "Spotify"], ["twitch", "Twitch"], ["patreon", "Patreon"], ["auth0", "Auth0"],
];

router.get("/api/auth/providers", serverAdmin, answer(async () => {
  let active = [];
  let healthy = false;
  let base = KRATOS_PUBLIC_URL;
  try {
    const login = await flow("login");
    active = socialIds(login);
    // Kratos names its public address in the form; the API may reach it under another one.
    base = String(login?.ui?.action || "").match(/^(https?:\/\/.*)\/self-service\//)?.[1] || base;
    healthy = true;
  } catch (err) {
    log.warn({ err: err.message }, "could not ask Ory Kratos for its providers");
  }
  const known = new Map(PROVIDERS);
  const ids = [...new Set([...active, ...known.keys()])];
  return {
    kratosHealthy: healthy,
    providers: ids.map((id) => ({
      id, displayName: known.get(id) || id, configured: active.includes(id),
      docs: "https://www.ory.sh/docs/kratos/social-signin/overview",
      callbackUrl: `${base}/self-service/methods/oidc/callback/${id}`,
    })),
  };
}));

async function identitySchemas() {
  const res = await fetch(`${KRATOS_PUBLIC_URL}/schemas`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw Object.assign(new Error("schemas not available"), { status: 502 });
  return res.json();
}

router.get("/api/auth/schemas", serverAdmin, answer(async () => {
  const schemas = await identitySchemas();
  return { schemas: schemas.map(({ id }) => ({ id, default: id === KRATOS_IDENTITY_SCHEMA_ID })) };
}));

router.get("/api/auth/schemas/:schema", serverAdmin, answer(async (req) => {
  const found = (await identitySchemas()).find((s) => s.id === req.params.schema);
  if (!found) throw refuse(404, "Schema not found.");
  return { id: found.id, schema: found.schema };
}));

// ─── Email templates ───

router.get("/api/auth/email-templates", serverAdmin, answer(async () => ({ ...(await templatesForEditing()), ...(await emailStatus()) })));

router.put("/api/auth/email-templates", serverAdmin, answer(async (req) => {
  const templates = cleanTemplates(req.body?.templates);
  await saveTemplates(templates);
  await writeAuditLog(req.tenant.email || req.tenant.id, "admin.email_templates.update", "settings", null, { templates: Object.keys(templates) }, req.tenant.id);
  return templatesForEditing();
}));

router.delete("/api/auth/email-templates", serverAdmin, answer(async (req) => {
  await resetTemplates();
  await writeAuditLog(req.tenant.email || req.tenant.id, "admin.email_templates.reset", "settings", null, {}, req.tenant.id);
  return templatesForEditing();
}));
