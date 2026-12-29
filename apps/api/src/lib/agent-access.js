// Checks every request a connected agent makes. A token alone is never enough: the approval, the
// person who gave it, their role and the project are read again each time, so removal works at once.
import { getPool, getPoolForDatabase } from "./state.js";
import { ensureInternalSchema, writeAuditLog } from "./internal.js";
import { hydraAdminRequest, introspectToken } from "./hydra.js";
import { kratosAdminRequest } from "./kratos.js";
import { ensureTenantDatabase } from "./tenant-db.js";
import { isInstanceAdmin } from "./admin.js";
import { agentConfig, resourceMetadataUrl } from "./agent-config.js";
import { agentPool } from "./agent-db.js";
import { allowedRoutes, decide, fromScopes, hideFields, intersect, roleCeiling, routeKey } from "./agent-permissions.js";
import { markKeyVerified } from "./rate-limits.js";
import logger from "./logger.js";

const log = logger.child({ module: "agents" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SUBJECT_PREFIX = "agent:";

export function bearerToken(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  return match ? match[1] : null;
}

/** What a person can do in a project right now, or null when they have no access to it. */
export async function personInProject(tenantId, projectId) {
  const { rows } = await getPool().query(
    `select t.id::text, t.identity_id::text, t.email, t.is_admin,
            p.id::text as project_id, p.name as project_name, p.tenant_id::text as project_tenant,
            o.name as org_name, coalesce(o.owner_tenant_id::text, p.tenant_id::text) as data_tenant,
            case when p.org_id is null then case when p.tenant_id::text = t.id::text then 'owner' end else m.role end as role,
            (select count(*)::int from truss_internal.projects x where x.tenant_id::text = p.tenant_id::text and x.status <> 'deleted') as account_projects,
            (select count(*)::int from truss_internal.organizations x where x.owner_tenant_id::text = coalesce(o.owner_tenant_id::text, p.tenant_id::text)) as data_orgs
     from truss_internal.tenants t
     join truss_internal.projects p on p.id::text = $2 and p.status <> 'deleted'
     left join truss_internal.organizations o on o.id::text = p.org_id::text
     left join truss_internal.org_members m on m.org_id::text = p.org_id::text and m.tenant_id::text = t.id::text
     where t.id::text = $1 and t.status = 'active'`,
    [tenantId, projectId]
  );
  const row = rows[0];
  if (!row?.role) return null;
  return {
    tenantId: row.id, identityId: row.identity_id, email: row.email, isAdminRow: row.is_admin,
    projectId: row.project_id, projectName: row.project_name, orgName: row.org_name,
    projectTenant: row.project_tenant, dataTenant: row.data_tenant, role: row.role,
    ownsAccount: row.project_tenant === row.id && row.account_projects === 1,
    sharedDatabase: row.data_orgs > 1,
  };
}

/** The approval with everything it depends on. Null when it no longer counts. Throws if a service is down. */
export async function liveGrant(id) {
  if (!UUID.test(id || "")) return null;
  const { rows: [grant] } = await getPool().query(`select * from truss_internal.agent_grants where id = $1 and removed_at is null`, [id]);
  if (!grant) return null;
  const person = await personInProject(grant.tenant_id, grant.project_id);
  if (!person) return null;
  const identity = await kratosAdminRequest(`/admin/identities/${encodeURIComponent(person.identityId)}`).catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });
  if (!identity || identity.state !== "active") return null;
  return { grant, person, isAdmin: isInstanceAdmin(person.isAdminRow, person.identityId, identity) };
}

/** Removes an agent for good. Its tokens stop working even if the sign-in server is down. */
export async function removeGrant(id, removedBy) {
  const { rows: [grant] } = await getPool().query(
    `update truss_internal.agent_grants set removed_at = now(), removed_by = $2 where id = $1 and removed_at is null returning *`, [id, removedBy]);
  if (!grant) return null;
  await hydraAdminRequest(`/admin/clients/${grant.hydra_client_id}`, { method: "DELETE" })
    .catch((err) => log.warn({ err: err.message, grant: id }, "could not delete the agent's sign-in client"));
  return grant;
}

/** Writes to the approver's audit log, and to the project owner's when that is someone else. */
export async function auditAgent(action, grant, actor, payload = {}) {
  const { rows } = await getPool().query(`select tenant_id from truss_internal.projects where id::text = $1`, [grant.project_id]);
  for (const tenantId of new Set([grant.tenant_id, rows[0]?.tenant_id].filter(Boolean))) {
    await writeAuditLog(actor, action, "agent", grant.id, { name: grant.client_name, project_id: grant.project_id, ...payload }, tenantId);
  }
}

// ─── Refused attempts: one audit entry per agent and route every ten minutes ───

const REFUSAL_WINDOW_MS = 10 * 60_000;
const MAX_REFUSALS = 5000;
const refusals = new Map();

export function shouldRecordRefusal(key, now = Date.now()) {
  const last = refusals.get(key);
  if (last && now - last < REFUSAL_WINDOW_MS) return false;
  refusals.delete(key);
  if (refusals.size >= MAX_REFUSALS) refusals.delete(refusals.keys().next().value);
  refusals.set(key, now);
  return true;
}

// ─── The check itself ───

export function unauthorized(res, config, message) {
  res.set("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(config)}", error="invalid_token"`);
  return res.status(401).json({ error: message, code: "INVALID_TOKEN" });
}

/** Resolves a token to { grant, person, permissions, ... }, or null when it does not count. */
export async function resolveAgentToken(token, config) {
  const info = await introspectToken(token);
  if (!info?.active || info.token_use !== "access_token") return null;
  if (!Array.isArray(info.aud) || !info.aud.includes(config.resource)) return null;
  if (!info.sub?.startsWith(SUBJECT_PREFIX)) return null;
  const live = await liveGrant(info.sub.slice(SUBJECT_PREFIX.length));
  if (!live || live.grant.hydra_client_id !== info.client_id) return null;
  const { grant, person, isAdmin } = live;
  return {
    grant, person, isAdmin,
    projectId: person.projectId, ownsAccount: person.ownsAccount, sharedDatabase: person.sharedDatabase,
    permissions: intersect(grant.permissions, fromScopes(info.scope), roleCeiling(person.role)),
  };
}

export async function authenticateAgent(req, res, next, token, config) {
  let access;
  try {
    await ensureInternalSchema();
    access = await resolveAgentToken(token, config);
  } catch (err) {
    log.error({ err: err.message }, "could not check an agent token");
    return res.status(503).json({ error: "The sign-in service is not available. Please try again." });
  }
  if (!access) return unauthorized(res, config, "This sign-in has expired or was removed. Connect the agent again.");

  const { grant, person } = access;
  const actor = `${SUBJECT_PREFIX}${grant.id}`;
  markKeyVerified(token, actor);
  getPool().query(
    `update truss_internal.agent_grants set last_used_at = now() where id = $1 and (last_used_at is null or last_used_at < now() - interval '30 seconds')`, [grant.id]
  ).catch(() => {});

  const key = routeKey(req);
  const { rule, refused, scope } = decide(key, access, req);
  if (refused) {
    if (shouldRecordRefusal(`${grant.id} ${key}`)) auditAgent("agent.refused", grant, actor, { route: key, reason: refused }).catch(() => {});
    if (scope) res.set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl(config)}"`);
    return res.status(403).json({ error: refused, code: "INSUFFICIENT_PERMISSIONS" });
  }

  // The route's own checks see a service_role key: everything narrower was decided above.
  req.apiKey = { id: actor, keyType: "service_role", tenantId: person.projectTenant, projectId: person.projectId, dataTenantId: person.dataTenant };
  req.agent = { ...access, routes: allowedRoutes(access) };
  req.tenant = { id: person.projectTenant, fromApiKey: true };
  if (rule.sql || rule.data) {
    const dbName = await ensureTenantDatabase(person.dataTenant).catch(() => null);
    if (!dbName) return res.status(503).json({ error: "This organization has no database of its own, so agents cannot use it." });
    req.tenantDbName = dbName;
    req.tenantPool = rule.sql ? agentPool(dbName, rule.level, grant.id) : getPoolForDatabase(dbName);
  }
  if (rule.hide) {
    const json = res.json.bind(res);
    res.json = (body) => json(hideFields(body, rule.hide));
  }
  return next();
}
