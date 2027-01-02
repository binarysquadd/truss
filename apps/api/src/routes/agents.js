import express from "express";
import http from "node:http";
import https from "node:https";
import { getPool } from "../lib/state.js";
import { notify } from "../lib/email.js";
import { ensureInternalSchema } from "../lib/internal.js";
import { logSecurityEvent } from "../lib/observability.js";
import { introspectToken } from "../lib/hydra.js";
import { agentConfig, isLoopbackHost } from "../lib/agent-config.js";
import { AREAS, DEFAULT_PERMISSIONS, SCOPES, allows, fromScopes, parsePermissions, roleCeiling } from "../lib/agent-permissions.js";
import { SUBJECT_PREFIX, auditAgent, liveGrant, personInProject, removeGrant } from "../lib/agent-access.js";
import { OAuthError, approve, checkRequest, hydraToken, isMetadataUrl, redirectWith, registerClient, splitToken } from "../lib/agent-oauth.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "agents" });

// ─── POST /mcp on the public address, passed to the MCP server ───

export function mcpProxy(req, res) {
  const upstream = process.env.TRUSS_MCP_INTERNAL_URL;
  const unavailable = () => {
    if (res.headersSent) return res.destroy();
    return res.status(503).json({ error: "The MCP server is not running on this Truss instance." });
  };
  if (!upstream) return unavailable();
  const target = new URL(req.originalUrl.slice(req.originalUrl.indexOf("/mcp")), upstream);
  const { host: _host, cookie: _cookie, connection: _connection, ...headers } = req.headers;
  const out = (target.protocol === "https:" ? https : http).request(target, { method: req.method, headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
    answer.on("error", () => res.destroy());
  });
  out.on("error", unavailable);
  res.on("close", () => out.destroy());
  req.pipe(out);
}

// ─── Public OAuth endpoints. They use no cookies, so they are mounted before the session check ───

export function oauthRouter(limits) {
  const router = express.Router();
  const enabled = (req, res, next) => {
    req.agentConfig = agentConfig();
    if (!req.agentConfig) return res.status(404).json({ error: "not_found", error_description: "Browser sign-in for agents is switched off on this server." });
    res.set("Cache-Control", "no-store");
    ensureInternalSchema().then(() => next(), next);
  };
  const form = express.urlencoded({ extended: false, limit: "32kb" });
  const answer = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof OAuthError) return res.status(err.status).json({ error: err.code, error_description: err.message });
      log.error({ err: err.message, path: req.path }, "agent sign-in failed");
      return res.status(503).json({ error: "temporarily_unavailable", error_description: "The sign-in service is not available. Please try again." });
    }
  };

  router.get("/.well-known/oauth-authorization-server", enabled, (req, res) => {
    const { issuer } = req.agentConfig;
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      scopes_supported: SCOPES,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  router.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], enabled, (req, res) => {
    const { issuer, resource } = req.agentConfig;
    res.json({ resource, authorization_servers: [issuer], scopes_supported: SCOPES, bearer_methods_supported: ["header"], resource_name: "Truss MCP server" });
  });

  router.post("/oauth/register", limits.credentials, enabled, answer(async (req, res) => {
    res.status(201).json(await registerClient(req.body));
  }));

  router.get("/oauth/authorize", limits.credentials, enabled, async (req, res) => {
    try {
      await checkRequest(req.query, req.agentConfig);
      return res.redirect(302, `/connect?${new URLSearchParams(req.query)}`);
    } catch (err) {
      const known = err instanceof OAuthError;
      if (!known) log.error({ err: err.message }, "agent sign-in failed");
      // Anyone can register an app, so only an app on the user's own computer is sent an error by redirect.
      if (known && err.redirect && isLoopbackHost(new URL(err.redirect.uri).hostname)) {
        return res.redirect(302, redirectWith(err.redirect, req.agentConfig, { error: err.code, error_description: err.message }));
      }
      return res.status(known ? err.status : 503).type("text/plain")
        .send(`This app could not be connected to Truss.\n\n${known ? err.message : "The sign-in service is not available. Please try again."}\n`);
    }
  });

  router.post("/oauth/token", limits.data, form, enabled, answer(async (req, res) => {
    const { grant_type: type, client_id: clientId, resource } = req.body || {};
    if (!["authorization_code", "refresh_token"].includes(type)) throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
    if (resource !== undefined && resource !== req.agentConfig.resource) throw new OAuthError("invalid_target", `resource must be ${req.agentConfig.resource}.`);
    const parts = splitToken(type === "refresh_token" ? req.body.refresh_token : req.body.code);
    const live = parts && await liveGrant(parts.grantId);
    if (!live || live.grant.client_id !== clientId) throw new OAuthError("invalid_grant", "The code or refresh token is not valid any more.");

    const { grant } = live;
    let tokens;
    try {
      tokens = await hydraToken(type === "refresh_token"
        ? { grant_type: type, client_id: grant.hydra_client_id, refresh_token: parts.token }
        : { grant_type: type, client_id: grant.hydra_client_id, code: parts.token, redirect_uri: String(req.body.redirect_uri || ""), code_verifier: String(req.body.code_verifier || "") });
    } catch (err) {
      if (err instanceof OAuthError) logSecurityEvent("agent_token_refused", { agent: grant.id, grant_type: type }, req.ip || "", grant.tenant_id);
      throw err;
    }
    await getPool().query(`update truss_internal.agent_grants set connected_at = coalesce(connected_at, now()), last_used_at = now() where id = $1`, [grant.id]);
    return res.json({
      access_token: tokens.access_token, token_type: "Bearer", expires_in: tokens.expires_in,
      refresh_token: `${grant.id}.${tokens.refresh_token}`,
      scope: String(tokens.scope || "").split(" ").filter((s) => SCOPES.includes(s)).join(" "),
    });
  }));

  // An app that signs out gives up the whole approval, so it also leaves the list of connected agents.
  router.post("/oauth/revoke", limits.data, form, enabled, answer(async (req, res) => {
    const token = String(req.body?.token || "");
    const parts = splitToken(token);
    const info = await introspectToken(parts ? parts.token : token);
    if (info?.active && info.sub?.startsWith(SUBJECT_PREFIX)) {
      const id = info.sub.slice(SUBJECT_PREFIX.length);
      const { rows: [grant] } = await getPool().query(
        `select id from truss_internal.agent_grants where id = $1 and client_id = $2 and hydra_client_id = $3`, [id, String(req.body.client_id || ""), info.client_id]);
      const removed = grant && await removeGrant(id, "agent");
      if (removed) await auditAgent("agent.remove", removed, `${SUBJECT_PREFIX}${id}`, { by: "the agent itself" });
    }
    res.status(200).end();
  }));

  return router;
}

// ─── Console: approve, list and remove. Session and CSRF checks run before these ───

export const router = express.Router();

// `available` is false when sign-in for agents is off, or this visitor has no account of their own.
function consoleConfig(req, res) {
  const config = agentConfig();
  if (config && req.tenant && !req.tenant.isDemo && req.tenant.id !== "local") return config;
  res.status(404).json({ error: "Browser sign-in for agents is switched off on this server." });
  return null;
}

function connectError(res, err) {
  if (err instanceof OAuthError) return res.status(err.status).json({ error: err.message });
  log.error({ err: err.message }, "could not connect an agent");
  return res.status(503).json({ error: "The sign-in service is not available. Please try again." });
}

async function projectChoices(tenantId) {
  const { rows } = await getPool().query(
    `select p.id::text from truss_internal.projects p
     left join truss_internal.org_members m on m.org_id::text = p.org_id::text and m.tenant_id::text = $1
     where p.status <> 'deleted' and (m.role is not null or (p.org_id is null and p.tenant_id::text = $1))
     order by p.created_at limit 200`, [tenantId]);
  const people = await Promise.all(rows.map(({ id }) => personInProject(tenantId, id)));
  return people.filter(Boolean).map((p) => ({ id: p.projectId, name: p.projectName, org: p.orgName, role: p.role, max: roleCeiling(p.role) }));
}

router.get("/api/agents/connect", async (req, res) => {
  const config = consoleConfig(req, res);
  if (!config) return;
  try {
    await ensureInternalSchema();
    const { client, redirect, scope } = await checkRequest(req.query, config);
    const asked = fromScopes(scope);
    const narrowed = AREAS.some((a) => asked[a] !== "off");
    return res.json({
      app: {
        name: client.name, redirect_host: new URL(redirect.uri).host, on_this_computer: isLoopbackHost(new URL(redirect.uri).hostname),
        published_by: isMetadataUrl(client.id) ? new URL(client.id).host : null,
      },
      email: req.tenant.email,
      is_admin: req.tenant.isAdmin === true,
      projects: await projectChoices(req.tenant.id),
      // An app may ask for less than the usual start. It never raises it.
      defaults: Object.fromEntries(AREAS.map((a) => [a, narrowed && asked[a] === "off" ? "off" : DEFAULT_PERMISSIONS[a]])),
    });
  } catch (err) {
    return connectError(res, err);
  }
});

router.post("/api/agents/connect", async (req, res) => {
  const config = consoleConfig(req, res);
  if (!config) return;
  try {
    await ensureInternalSchema();
    const request = await checkRequest(req.body?.request || {}, config);
    if (req.body.approve !== true) {
      return res.json({ redirect_to: redirectWith(request.redirect, config, { error: "access_denied", error_description: "The user did not approve the connection." }) });
    }
    const permissions = parsePermissions(req.body.permissions);
    if (!permissions || AREAS.every((a) => permissions[a] === "off")) return res.status(400).json({ error: "Choose at least one permission." });
    const person = await personInProject(req.tenant.id, String(req.body.project_id || ""));
    if (!person) return res.status(403).json({ error: "You have no access to this project." });
    const ceiling = roleCeiling(person.role);
    if (AREAS.some((a) => !allows(ceiling[a], permissions[a]))) return res.status(403).json({ error: `Your role (${person.role}) cannot give an agent these permissions.` });

    const { grant, code } = await approve(request, { tenantId: person.tenantId, projectId: person.projectId, permissions }, config);
    await auditAgent("agent.approve", grant, req.tenant.email, { permissions, redirect_host: grant.redirect_host });
    notify(req.tenant.id, "security", { subject: "An AI agent was connected", lines: [`The agent "${grant.client_name}" now has access to one of your projects.`, "If this was not you, remove it on the Agents page and change your password."] });
    return res.json({ redirect_to: redirectWith(request.redirect, config, { code }) });
  } catch (err) {
    return connectError(res, err);
  }
});

// You see the agents you approved, and every agent in organizations you own or administer.
const VISIBLE = `
  from truss_internal.agent_grants g
  join truss_internal.projects p on p.id::text = g.project_id
  left join truss_internal.organizations o on o.id::text = p.org_id::text
  left join truss_internal.tenants t on t.id::text = g.tenant_id
  left join truss_internal.org_members m on m.org_id::text = p.org_id::text and m.tenant_id::text = $1
  where g.removed_at is null and (g.tenant_id = $1 or m.role in ('owner', 'admin'))`;

router.get("/api/agents", async (req, res) => {
  if (!consoleConfig(req, res)) return;
  await ensureInternalSchema();
  const { rows } = await getPool().query(
    `select g.id, g.client_name as name, g.redirect_host, g.permissions, g.created_at, g.last_used_at,
            t.email as approved_by, p.name as project, o.name as org ${VISIBLE}
       and (g.connected_at is not null or g.created_at > now() - interval '10 minutes')
     order by g.created_at desc limit 500`, [req.tenant.id]);
  return res.json({ url: agentConfig().resource, agents: rows });
});

router.delete("/api/agents/:id", async (req, res) => {
  if (!consoleConfig(req, res)) return;
  await ensureInternalSchema();
  const { rows } = await getPool().query(`select g.id ${VISIBLE} and g.id = $2`, [req.tenant.id, req.params.id]);
  const removed = rows.length > 0 && await removeGrant(req.params.id, req.tenant.email);
  if (!removed) return res.status(404).json({ error: "This agent is not connected any more." });
  await auditAgent("agent.remove", removed, req.tenant.email);
  return res.json({ ok: true });
});
