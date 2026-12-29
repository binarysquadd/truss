// What an administrator can do to another person's account, with the checks that keep one administrator left.
import { getPool } from "./state.js";
import { kratosAdminRequest, parseLinkHeader } from "./kratos.js";
import { adminIdentityIds, isInstanceAdmin } from "./admin.js";
import { removeGrant } from "./agent-access.js";
import { dropTenantDatabase } from "./tenant-db.js";
import { closeRevokedKeyClients } from "./realtime.js";
import { forgetIdentity } from "./session.js";

const PAGE_SIZE = 250;
const ADMIN_LOCK = 723_015_1;

/** An error whose message is meant for the person who made the request. */
export const refuse = (status, message, extra = {}) => Object.assign(new Error(message), { status, isAnswer: true, ...extra });

const identityPath = (id) => `/admin/identities/${encodeURIComponent(id)}`;

export const getIdentity = (id) => kratosAdminRequest(identityPath(id));

export const patchIdentity = (id, operations) => kratosAdminRequest(identityPath(id), { method: "PATCH", body: operations });

/** Every identity, a page at a time. */
export async function* identityPages(pageSize = PAGE_SIZE) {
  let token = null;
  do {
    const query = new URLSearchParams({ page_size: String(pageSize), ...(token ? { page_token: token } : {}) });
    const { data, headers } = await kratosAdminRequest(`/admin/identities?${query}`, { includeHeaders: true });
    yield data || [];
    token = data?.length ? parseLinkHeader(headers.get("link")).next : null;
  } while (token);
}

/** The ids, out of these, that have administrator rights recorded in the Truss database. */
async function adminRows(ids) {
  const { rows } = await getPool().query(`select identity_id from truss_internal.tenants where is_admin and identity_id = any($1)`, [ids]);
  return new Set(rows.map((r) => r.identity_id));
}

/** Which of these identities administer the whole server. */
export async function administratorsAmong(identities) {
  const recorded = await adminRows(identities.map((i) => i.id));
  return new Set(identities.filter((i) => isInstanceAdmin(recorded.has(i.id), i.id, i)).map((i) => i.id));
}

async function anotherActiveAdministrator(exceptId) {
  const { rows } = await getPool().query(`select identity_id from truss_internal.tenants where is_admin and identity_id not in ('local', $1)`, [exceptId]);
  for (const id of new Set([...rows.map((r) => r.identity_id), ...adminIdentityIds()])) {
    if (id === exceptId) continue;
    const identity = await getIdentity(id).catch((err) => { if (err.status === 404) return null; throw err; });
    if (identity?.state === "active") return true;
  }
  for await (const page of identityPages()) {
    if (page.some((i) => i.id !== exceptId && i.state === "active" && i.metadata_public?.truss_admin === true)) return true;
  }
  return false;
}

/** Throws when this is the only active administrator left. */
export async function assertNotLastAdministrator(identity) {
  if (!(await administratorsAmong([identity])).has(identity.id)) return;
  if (!(await anotherActiveAdministrator(identity.id))) {
    throw refuse(409, "This is the only administrator of this server. Make someone else an administrator first.");
  }
}

/** Throws when an administrator is about to lock themselves out, or remove the last administrator. */
export async function assertCanCutOff(identity, callerIdentityId) {
  if (identity.id === callerIdentityId) throw refuse(409, "You cannot do this to your own account. Ask another administrator.");
  await assertNotLastAdministrator(identity);
}

/** One at a time across all API servers, so two administrators cannot remove each other at the same moment. */
export async function withAdminLock(work) {
  const client = await getPool().connect();
  try {
    await client.query("select pg_advisory_lock($1)", [ADMIN_LOCK]);
    return await work();
  } finally {
    await client.query("select pg_advisory_unlock($1)", [ADMIN_LOCK]).catch(() => {});
    client.release();
  }
}

/** Ends every session of a person, here and in the sign-in service. */
export async function endSessions(identityId) {
  await kratosAdminRequest(`${identityPath(identityId)}/sessions`, { method: "DELETE" }).catch((err) => { if (err.status !== 404) throw err; });
  forgetIdentity(identityId);
}

/** Lets a person in again, or shuts them out: sign-in, sessions, agents and their own API keys. */
export async function setIdentityState(identity, state, adminMetadata = identity.metadata_admin) {
  await patchIdentity(identity.id, [
    { op: "replace", path: "/state", value: state },
    { op: "add", path: "/metadata_admin", value: adminMetadata || {} },
  ]);
  await getPool().query(
    `update truss_internal.tenants set status = $2, updated_at = now() where identity_id = $1 and status <> 'deleted'`,
    [identity.id, state === "active" ? "active" : "suspended"]
  );
  if (state !== "active") {
    await endSessions(identity.id);
    await closeRevokedKeyClients();
  }
}

/** Gives or takes administrator rights. */
export async function setAdministrator(identity, admin) {
  const { truss_admin: _old, ...rest } = identity.metadata_public || {};
  await patchIdentity(identity.id, [{ op: "add", path: "/metadata_public", value: admin ? { ...rest, truss_admin: true } : rest }]);
  await getPool().query(`update truss_internal.tenants set is_admin = $2, updated_at = now() where identity_id = $1`, [identity.id, admin]);
  forgetIdentity(identity.id);
}

/**
 * Removes a person for good. Refuses while other people use an organization they own.
 * Databases and files are detached, not erased, the same as when a project's owner is removed by hand.
 */
export async function removePerson(identityId) {
  const pool = getPool();
  const { rows: [tenant] } = await pool.query(`select id from truss_internal.tenants where identity_id = $1`, [identityId]);
  const deleteIdentity = () => kratosAdminRequest(identityPath(identityId), { method: "DELETE" }).catch((err) => { if (err.status !== 404) throw err; });
  if (!tenant) {
    await deleteIdentity();
    return forgetIdentity(identityId);
  }

  const { rows: shared } = await pool.query(
    `select o.name from truss_internal.organizations o
     where o.owner_tenant_id = $1 and exists (select 1 from truss_internal.org_members m where m.org_id = o.id and m.tenant_id <> $1)`, [tenant.id]);
  if (shared.length) {
    const names = shared.map((o) => o.name).join(", ");
    throw refuse(409, `Other people use an organization this account owns: ${names}. Remove its members or delete the organization first.`);
  }
  const { rows: clashes } = await pool.query(
    `select p.name from truss_internal.projects p join truss_internal.organizations o on o.id = p.org_id
     join truss_internal.projects x on x.tenant_id = o.owner_tenant_id and x.slug = p.slug
     where p.tenant_id = $1 and o.owner_tenant_id <> $1`, [tenant.id]);
  if (clashes.length) {
    throw refuse(409, `The organization's owner already has a project with the same name: ${clashes.map((p) => p.name).join(", ")}. Rename or delete it first.`);
  }

  const { rows: grants } = await pool.query(`select id from truss_internal.agent_grants where tenant_id = $1 and removed_at is null`, [tenant.id]);
  const client = await pool.connect();
  try {
    await client.query("begin");
    // Projects made inside someone else's organization stay with that organization.
    const kept = await client.query(
      `update truss_internal.projects p set tenant_id = o.owner_tenant_id, updated_at = now() from truss_internal.organizations o
       where o.id = p.org_id and p.tenant_id = $1 and o.owner_tenant_id <> $1 returning p.id, p.tenant_id`, [tenant.id]);
    for (const { id, tenant_id: owner } of kept.rows) {
      await client.query(`update truss_internal.api_keys set tenant_id = $2 where project_id::text = $1::text`, [id, owner]);
      await client.query(`update truss_internal.environments set tenant_id = $2 where project_id = $1::text`, [id, owner]);
    }
    await client.query(`update truss_internal.projects set status = 'deleted', updated_at = now() where tenant_id = $1`, [tenant.id]);
    for (const table of ["api_keys", "org_members", "webhooks", "saved_queries", "saved_connections", "billing_config"]) {
      await client.query(`delete from truss_internal.${table} where tenant_id = $1`, [tenant.id]);
    }
    await client.query(`delete from truss_internal.billing_config where key = $1`, [`auth_webhooks_${tenant.id}`]);
    await client.query(`delete from truss_internal.organizations where owner_tenant_id = $1`, [tenant.id]);
    await client.query(
      `update truss_internal.tenants set status = 'deleted', is_admin = false, email = '', display_name = 'Deleted account', updated_at = now() where id = $1`, [tenant.id]);
    // Last, so that nothing above is kept when the sign-in service cannot be reached.
    await deleteIdentity();
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  forgetIdentity(identityId);
  for (const { id } of grants) await removeGrant(id, "account deleted");
  await dropTenantDatabase(tenant.id);
  await closeRevokedKeyClients();
}
