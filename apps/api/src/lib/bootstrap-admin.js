// First-boot default admin (Grafana / ArgoCD style).
// If Kratos has no identities yet, seed a default admin so a self-hoster can log
// in immediately instead of self-registering. The identity is flagged admin via
// metadata_public.truss_admin (honored by session.js). Idempotent + best-effort:
// it skips the moment any identity exists, and never blocks/crashes startup.
//
//   TRUSS_BOOTSTRAP_ADMIN=false           disable entirely
//   TRUSS_BOOTSTRAP_ADMIN_EMAIL=...        default admin@truss.local
//   TRUSS_BOOTSTRAP_ADMIN_PASSWORD=...     if unset, a random one is written to backups/initial-admin-password
import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BACKUP_DIR } from "./backups.js";
import { kratosAdminRequest, getKratosAdminBaseUrl } from "./kratos.js";
import { KRATOS_IDENTITY_SCHEMA_ID } from "./state.js";
import logger from "./logger.js";

const defaultLog = logger.child({ module: "bootstrap-admin" });

const ENABLED = process.env.TRUSS_BOOTSTRAP_ADMIN !== "false";
const EMAIL = (process.env.TRUSS_BOOTSTRAP_ADMIN_EMAIL || "admin@truss.local").trim();
const PASSWORD_ENV = (process.env.TRUSS_BOOTSTRAP_ADMIN_PASSWORD || "").trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A password only the owner of the install can read. A retry or restart reuses the one already there. */
async function passwordFromFile(file) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${crypto.randomBytes(18).toString("base64url")}\n`, { mode: 0o600, flag: "wx" })
    .catch((err) => { if (err.code !== "EEXIST") throw err; });
  return (await readFile(file, "utf8")).trim();
}

/** The generated password goes in the backup folder, because that survives a new container. */
export async function bootstrapAdmin({ dir = BACKUP_DIR, password: chosen = PASSWORD_ENV, retryMs = 3000, log = defaultLog } = {}) {
  if (!ENABLED || !getKratosAdminBaseUrl()) return; // disabled or no Kratos (e.g. dev no-auth)
  const file = path.join(dir, "initial-admin-password");

  // Kratos may still be starting when the API boots, so retry a few times.
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const existing = await kratosAdminRequest("admin/identities?per_page=1");
      if (Array.isArray(existing) && existing.length > 0) return; // not first boot — done

      const password = chosen || await passwordFromFile(file).catch((err) => {
        log.error({ err: err.message, file }, "No admin was created, because its password could not be saved. Set TRUSS_BOOTSTRAP_ADMIN_PASSWORD and restart.");
      });
      if (!password) return;
      await kratosAdminRequest("admin/identities", {
        method: "POST",
        body: {
          schema_id: KRATOS_IDENTITY_SCHEMA_ID,
          state: "active",
          traits: { email: EMAIL },
          credentials: { password: { config: { password } } },
          metadata_public: { truss_admin: true },
        },
      });
      log.warn(
        { email: EMAIL, password: chosen ? "the one you set in TRUSS_BOOTSTRAP_ADMIN_PASSWORD" : `in the file ${file}` },
        "Default admin created. Log in and change the password under Settings, Account."
      );
      return;
    } catch (err) {
      if (attempt === 10) { log.error({ err: err.message }, "bootstrap admin: giving up (Kratos unreachable?)"); return; }
      await sleep(retryMs);
    }
  }
}
