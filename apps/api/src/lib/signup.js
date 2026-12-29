import { getPool, KRATOS_IDENTITY_SCHEMA_ID, KRATOS_PUBLIC_URL } from "./state.js";
import { ensureInternalSchema } from "./internal.js";
import { kratosAdminRequest } from "./kratos.js";
import logger from "./logger.js";

const log = logger.child({ module: "signup" });

export const SIGNUP_DISABLED = { error: "Sign-up is turned off. Ask an administrator for an invitation.", code: "SIGNUP_DISABLED" };

/** Open when not set, so upgrades keep working. Any value other than true closes it. */
export const signupAllowed = (env = process.env) => ["", "true"].includes((env.TRUSS_ALLOW_SIGNUP || "").trim().toLowerCase());

/** True when this token is an unused, unexpired invitation for this address. */
export async function hasOpenInvite(token, email) {
  if (typeof token !== "string" || !token || !getPool()) return false;
  await ensureInternalSchema();
  const { rowCount } = await getPool().query(
    `SELECT 1 FROM truss_internal.invitations WHERE token = $1 AND lower(email) = lower($2) AND accepted_at IS NULL AND expires_at > now()`,
    [token, email]
  );
  return rowCount > 0;
}

/** Kratos refuses all sign-ups when they are off, so an invited account is made through its admin API. */
export const createInvitedIdentity = (email, password) => kratosAdminRequest("admin/identities", {
  method: "POST",
  body: { schema_id: KRATOS_IDENTITY_SCHEMA_ID, state: "active", traits: { email }, credentials: { password: { config: { password } } } },
});

/** The API cannot turn off sign-up in a Kratos it does not configure, so say when the two disagree. */
export async function warnIfKratosAllowsSignup() {
  if (signupAllowed() || !KRATOS_PUBLIC_URL) return;
  if (process.env.TRUSS_BOOTSTRAP_ADMIN === "false") {
    log.warn("TRUSS_ALLOW_SIGNUP and TRUSS_BOOTSTRAP_ADMIN are both off: on a new install nobody can sign in.");
  }
  const res = await fetch(`${KRATOS_PUBLIC_URL}/self-service/registration/api`, { headers: { accept: "application/json" } }).catch(() => null);
  if (res?.ok) {
    log.warn("TRUSS_ALLOW_SIGNUP is off, but Kratos still accepts sign-ups sent to it directly. Set selfservice.flows.registration.enabled to false in Kratos.");
  }
}
