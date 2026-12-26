import { createRemoteJWKSet, jwtVerify } from "jose";
import { HYDRA_PUBLIC_URL } from "./state.js";
import { logSecurityEvent } from "./observability.js";

const ASYMMETRIC = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const MIN_SECRET_LENGTH = 32;

/** Reads the trust settings. Without an explicit key source, the bundled OAuth2 server is trusted. */
export function tokenConfig(env = process.env, hydraUrl = HYDRA_PUBLIC_URL) {
  const read = (name) => (env[name] || "").trim();
  const secret = read("TRUSS_JWT_SECRET");
  if (secret && secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`TRUSS_JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  const jwksUrl = read("TRUSS_JWT_JWKS_URL")
    || (!secret && hydraUrl ? `${hydraUrl.replace(/\/+$/, "")}/.well-known/jwks.json` : "");
  return { secret, jwksUrl, issuer: read("TRUSS_JWT_ISSUER"), audience: read("TRUSS_JWT_AUDIENCE") };
}

/** Returns verify(token) -> claims. It throws unless the signature, expiry and subject all check out. */
export function createVerifier({ secret, jwksUrl, issuer, audience }) {
  const hmacKey = secret ? new TextEncoder().encode(secret) : null;
  const jwks = jwksUrl ? createRemoteJWKSet(new URL(jwksUrl)) : null;
  const checks = {
    requiredClaims: ["sub", "exp"],
    clockTolerance: 5,
    ...(issuer ? { issuer } : {}),
    ...(audience ? { audience: audience.split(",").map((a) => a.trim()).filter(Boolean) } : {}),
  };
  const attempts = [
    ...(hmacKey ? [(token) => jwtVerify(token, hmacKey, { ...checks, algorithms: ["HS256"] })] : []),
    ...(jwks ? [(token) => jwtVerify(token, jwks, { ...checks, algorithms: ASYMMETRIC })] : []),
  ];

  return async function verify(token) {
    let lastError = new Error("no token signing key is configured");
    for (const attempt of attempts) {
      try {
        const { payload } = await attempt(token);
        // A client acting for itself is not a user, and its id may have been chosen by whoever created it.
        if (payload.client_id && payload.client_id === payload.sub) throw new Error("machine tokens cannot act as a user");
        return payload;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };
}

let _verify = null;

/** Express middleware, after apiKeyAuth: sets req.endUser from a verified token, or answers 401. */
export async function verifyEndUser(req, res, next) {
  const header = req.headers.authorization;
  if (!header || req.apiKey?.keyType === "service_role") return next();
  try {
    _verify ??= createVerifier(tokenConfig());
    req.endUser = await _verify(header.replace(/^Bearer\s+/i, ""));
  } catch (error) {
    logSecurityEvent("invalid_user_token", { key_id: req.apiKey?.id, path: req.path, reason: error.code || error.message }, req.ip || "", null);
    return res.status(401).json({ error: "The user token could not be verified.", code: "INVALID_USER_TOKEN" });
  }
  return next();
}
