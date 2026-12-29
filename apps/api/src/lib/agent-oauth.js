// Browser sign-in for AI agents, following the Model Context Protocol authorization spec.
// Hydra keeps the codes and tokens, rotates refresh tokens and enforces PKCE. This file adds what
// Hydra lacks: client ID metadata documents, resource indicators, and one client per approval, so
// removing an agent removes everything it holds.
import crypto from "node:crypto";
import { getPool, HYDRA_PUBLIC_URL } from "./state.js";
import { hydraAdminRequest } from "./hydra.js";
import { fetchPublic } from "./ssrf.js";
import { isLoopbackHost } from "./agent-config.js";
import { SCOPES, toScopes } from "./agent-permissions.js";
import { SUBJECT_PREFIX } from "./agent-access.js";

export class OAuthError extends Error {
  /** `redirect` is set once the redirect address itself has been checked. */
  constructor(code, description, { status = 400, redirect = null } = {}) {
    super(description);
    Object.assign(this, { code, status, redirect });
  }
}

const MAX_REDIRECT_URIS = 20;
const HYDRA_SCOPE = [...SCOPES, "offline_access"].join(" ");

// ─── Redirect addresses ───

/** https anywhere, or http on this computer. Nothing else can receive a code. */
export function isAllowedRedirect(raw) {
  if (typeof raw !== "string" || raw.length > 2000 || raw.includes("#")) return false;
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

const LOOPBACK_START = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//;
const LOOPBACK_PORT = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])):\d+/;

/** Exact match of the text. Only the port may differ, and only on this computer, because desktop apps pick a free one. */
export function matchesRedirect(requested, registered) {
  if (!isAllowedRedirect(requested)) return false;
  if (registered.includes(requested)) return true;
  const withoutPort = (raw) => raw.replace(LOOPBACK_PORT, "$1");
  return LOOPBACK_START.test(requested) && registered.some((r) => LOOPBACK_START.test(r) && withoutPort(r) === withoutPort(requested));
}

// ─── Who is asking ───

// Drops control and direction characters, which could make a name look like something else.
export const cleanName = (name) => String(name ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 80);

/** Checks what an app says about itself. Returns { name, redirectUris }. */
export function readClientMetadata(doc, code = "invalid_client_metadata") {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new OAuthError(code, "The client metadata must be a JSON object.");
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(isAllowedRedirect)) {
    throw new OAuthError(code === "invalid_client_metadata" ? "invalid_redirect_uri" : code, "redirect_uris must be https addresses, or http on localhost.");
  }
  if (doc.grant_types && !(Array.isArray(doc.grant_types) && doc.grant_types.includes("authorization_code"))) {
    throw new OAuthError(code, "Only the authorization_code grant is supported.");
  }
  return { name: cleanName(doc.client_name) || "Unnamed app", redirectUris: uris };
}

export function isMetadataUrl(clientId) {
  let url;
  try { url = new URL(clientId); } catch { return false; }
  return url.protocol === "https:" && url.pathname !== "/" && !url.hash && !url.username && !url.password && url.href === clientId;
}

const documents = new Map(); // client id -> { client, until }
const MAX_DOCUMENTS = 500;

export function cacheSeconds(headers = {}) {
  const control = String(headers["cache-control"] || "");
  if (/no-store|no-cache/i.test(control)) return 0;
  return Math.min(Number(/max-age=(\d+)/i.exec(control)?.[1] ?? 300), 86_400);
}

async function fetchMetadata(clientId, fetchDocument) {
  const cached = documents.get(clientId);
  if (cached && cached.until > Date.now()) return cached.client;
  let res;
  try {
    res = await fetchDocument(clientId, { headers: { accept: "application/json" }, timeoutMs: 5000, maxBytes: 16_384 });
  } catch {
    throw new OAuthError("invalid_client", "The app's client metadata document could not be loaded.");
  }
  let doc = null;
  if (res.status === 200) { try { doc = JSON.parse(res.text); } catch { /* reported below */ } }
  if (!doc || doc.client_id !== clientId) throw new OAuthError("invalid_client", "The app's client metadata document is not valid.");
  // Treating an app that promised to prove itself as a public one would drop that protection.
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") {
    throw new OAuthError("invalid_client", "Only public clients (token_endpoint_auth_method none) are supported.");
  }
  const client = { id: clientId, ...readClientMetadata(doc, "invalid_client") };
  documents.delete(clientId);
  if (documents.size >= MAX_DOCUMENTS) documents.delete(documents.keys().next().value);
  documents.set(clientId, { client, until: Date.now() + cacheSeconds(res.headers) * 1000 });
  return client;
}

/** Finds an app by its client id: a metadata document address, or a registration made here. */
export async function findClient(clientId, { fetchDocument = fetchPublic } = {}) {
  if (typeof clientId !== "string" || !clientId || clientId.length > 1000) throw new OAuthError("invalid_client", "client_id is missing or not valid.");
  if (isMetadataUrl(clientId)) return fetchMetadata(clientId, fetchDocument);
  const { rows: [row] } = await getPool().query(
    `update truss_internal.agent_clients set last_used_at = now() where id = $1 returning id, name, redirect_uris`, [clientId]);
  if (!row) throw new OAuthError("invalid_client", "This app is not registered here. Remove the connection in the app and add it again.");
  return { id: row.id, name: row.name, redirectUris: row.redirect_uris };
}

export async function registerClient(doc) {
  const { name, redirectUris } = readClientMetadata(doc);
  const id = crypto.randomUUID();
  await getPool().query(`insert into truss_internal.agent_clients (id, name, redirect_uris) values ($1, $2, $3)`, [id, name, JSON.stringify(redirectUris)]);
  return {
    client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
  };
}

// ─── The request ───

/** Checks an authorization request. Used when it arrives and again when the user approves it. */
export async function checkRequest(query, config, options) {
  for (const [name, value] of Object.entries(query)) {
    if (typeof value !== "string") throw new OAuthError("invalid_request", `${cleanName(name)} was sent more than once.`);
  }
  const client = await findClient(query.client_id, options);
  if (!matchesRedirect(query.redirect_uri, client.redirectUris)) {
    throw new OAuthError("invalid_request", "The redirect address does not match the ones this app registered.");
  }
  const redirect = { uri: query.redirect_uri, state: query.state };
  const refuse = (code, message) => { throw new OAuthError(code, message, { redirect }); };
  if (query.response_type !== "code") refuse("unsupported_response_type", "response_type must be code.");
  if (query.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(query.code_challenge || "")) {
    refuse("invalid_request", "PKCE with code_challenge_method S256 is required.");
  }
  if (query.resource !== config.resource) refuse("invalid_target", `resource must be ${config.resource}.`);
  return { client, redirect, codeChallenge: query.code_challenge, scope: query.scope || "" };
}

/** Where to send the browser. `iss` lets the app check who answered. */
export function redirectWith({ uri, state }, config, params) {
  const url = new URL(uri);
  for (const [k, v] of Object.entries({ ...params, state, iss: config.issuer })) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

// ─── Hydra ───

/** Walks Hydra's own login and consent steps for a user who already approved on our page. */
async function codeFromHydra({ clientId, redirectUri, codeChallenge, scope, subject, resource }) {
  const cookies = new Map();
  // Hydra answers with its public address, which this server may not be able to reach.
  const visit = async (location) => {
    const { pathname, search } = new URL(location, "http://hydra");
    const target = `${HYDRA_PUBLIC_URL.replace(/\/+$/, "")}${pathname.slice(pathname.indexOf("/oauth2/auth"))}${search}`;
    const res = await fetch(target, {
      redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "), "x-forwarded-proto": "https" },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    const next = res.headers.get("location");
    if (!next) throw new Error(`the sign-in server answered ${res.status} without a redirect`);
    return new URL(next, "http://hydra").searchParams;
  };
  const step = (params, name) => {
    const value = params.get(name);
    if (!value) throw new Error(`the sign-in server sent no ${name}: ${params.get("error_description") || params.get("error") || "unknown reason"}`);
    return value;
  };

  const query = new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope, audience: resource,
    state: crypto.randomBytes(16).toString("hex"), code_challenge: codeChallenge, code_challenge_method: "S256",
  });
  const login = step(await visit(`/oauth2/auth?${query}`), "login_challenge");
  const afterLogin = await hydraAdminRequest(`/admin/oauth2/auth/requests/login/accept?login_challenge=${encodeURIComponent(login)}`, { method: "PUT", body: { subject, remember: false } });
  const consent = step(await visit(afterLogin.redirect_to), "consent_challenge");
  const afterConsent = await hydraAdminRequest(`/admin/oauth2/auth/requests/consent/accept?consent_challenge=${encodeURIComponent(consent)}`, {
    method: "PUT", body: { grant_scope: scope.split(" "), grant_access_token_audience: [resource], remember: false },
  });
  return step(await visit(afterConsent.redirect_to), "code");
}

/** Stores the approval and returns { grant, code }. Leaves nothing behind when a step fails. */
export async function approve({ client, redirect, codeChallenge }, { tenantId, projectId, permissions }, config) {
  const id = crypto.randomUUID();
  const hydraClientId = crypto.randomUUID();
  const scope = [...toScopes(permissions), "offline_access"].join(" ");
  const access = "30m";
  try {
    await hydraAdminRequest("/admin/clients", {
      method: "POST",
      body: {
        client_id: hydraClientId, client_name: `AI agent: ${client.name}`, owner: "truss-agents", metadata: { truss_agent: id },
        redirect_uris: [redirect.uri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        scope: HYDRA_SCOPE.split(" ").filter((s) => scope.split(" ").includes(s)).join(" "), audience: [config.resource],
        token_endpoint_auth_method: "none", access_token_strategy: "opaque",
        authorization_code_grant_access_token_lifespan: access, refresh_token_grant_access_token_lifespan: access,
        authorization_code_grant_refresh_token_lifespan: "720h", refresh_token_grant_refresh_token_lifespan: "720h",
      },
    });
    const { rows: [grant] } = await getPool().query(
      `insert into truss_internal.agent_grants (id, client_id, client_name, redirect_host, hydra_client_id, tenant_id, project_id, permissions)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [id, client.id, client.name, new URL(redirect.uri).host, hydraClientId, tenantId, projectId, JSON.stringify(permissions)]
    );
    const code = await codeFromHydra({ clientId: hydraClientId, redirectUri: redirect.uri, codeChallenge, scope, subject: `${SUBJECT_PREFIX}${id}`, resource: config.resource });
    return { grant, code: `${id}.${code}` };
  } catch (err) {
    await getPool().query(`delete from truss_internal.agent_grants where id = $1`, [id]).catch(() => {});
    await hydraAdminRequest(`/admin/clients/${hydraClientId}`, { method: "DELETE" }).catch(() => {});
    throw err;
  }
}

/** Codes and refresh tokens carry the approval's id in front, so we know which Hydra client they belong to. */
export function splitToken(value) {
  const match = /^([0-9a-f-]{36})\.(\S+)$/.exec(typeof value === "string" ? value : "");
  return match ? { grantId: match[1], token: match[2] } : null;
}

export async function hydraToken(params) {
  const res = await fetch(`${HYDRA_PUBLIC_URL.replace(/\/+$/, "")}/oauth2/token`, {
    method: "POST", body: new URLSearchParams(params), headers: { "x-forwarded-proto": "https" }, signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => null);
  if (res.status >= 500 || !data) throw new Error(`the sign-in server answered ${res.status}`);
  if (!res.ok) throw new OAuthError("invalid_grant", "The code or refresh token is not valid any more.");
  return data;
}

/** Daily: forget approvals that were never finished or have expired, and registrations nobody uses. */
export async function cleanupAgents(removeGrant) {
  const pool = getPool();
  if (!pool) return;
  const { rows } = await pool.query(
    `select id from truss_internal.agent_grants where removed_at is null and
       ((connected_at is null and created_at < now() - interval '1 day') or coalesce(last_used_at, connected_at) < now() - interval '31 days')`);
  for (const { id } of rows) await removeGrant(id, "expired");
  await pool.query(`delete from truss_internal.agent_grants where connected_at is null and removed_at is not null`);
  await pool.query(`delete from truss_internal.agent_clients where last_used_at < now() - interval '90 days'`);
}
