const ADMIN_IDENTITY_IDS = (process.env.TRUSS_ADMIN_IDENTITY_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

export const adminIdentityIds = () => ADMIN_IDENTITY_IDS;

/** Whether an account administers the whole server. */
export const isInstanceAdmin = (adminFlag, identityId, identity) =>
  Boolean(adminFlag) || ADMIN_IDENTITY_IDS.includes(identityId) || identity?.metadata_public?.truss_admin === true;
