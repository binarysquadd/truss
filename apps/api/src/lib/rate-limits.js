import crypto from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

const WINDOW_MS = 60 * 1000;
const CREDENTIALS_PER_MINUTE = 30;
const EXPENSIVE_PER_MINUTE = 30;

// ─── Keys that recently passed authentication ───
// Only these get their own budget: a header nobody has checked must not let a caller escape the limit.
const VERIFIED_FOR_MS = 60 * 1000;
const MAX_VERIFIED = 10_000;
const verifiedKeys = new Map(); // hash of the key -> { id, until }
const hashKey = (rawKey) => crypto.createHash("sha256").update(String(rawKey)).digest("hex");

export function markKeyVerified(rawKey, id) {
  const hash = hashKey(rawKey);
  verifiedKeys.delete(hash);
  if (verifiedKeys.size >= MAX_VERIFIED) verifiedKeys.delete(verifiedKeys.keys().next().value);
  verifiedKeys.set(hash, { id, until: Date.now() + VERIFIED_FOR_MS });
}

function verifiedKeyId(req) {
  const rawKey = req.headers.apikey || req.headers["x-api-key"] || /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "")?.[1];
  const entry = rawKey && verifiedKeys.get(hashKey(rawKey));
  return entry && entry.until > Date.now() ? entry.id : null;
}

// ─── Who is calling ───

export const trustedProxyHops = (env = process.env) => Number(env.TRUST_PROXY_HOPS || 1);

/** The same answer as Express's req.ip, for WebSocket upgrades, which never reach Express. */
export function clientIp(req, hops = trustedProxyHops()) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const chain = [req.socket.remoteAddress || "unknown", ...forwarded.reverse()];
  return chain[Math.min(hops, chain.length - 1)];
}

const address = (req) => ipKeyGenerator(req.ip || "unknown");
// req.tenant is set only after the session was checked. All demo visitors share one tenant.
const signedInAs = (req) => (req.tenant && !req.tenant.isDemo ? req.tenant.id : null);

// ─── Limits ───

function perMinute(env, name, fallback) {
  const value = Number(env[name]);
  return env[name] && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** 0 turns one limit off, TRUSS_DISABLE_RATE_LIMIT turns all of them off (test runs only). */
export function createRateLimits(env = process.env) {
  const disabled = env.TRUSS_DISABLE_RATE_LIMIT === "true";
  const anonymous = perMinute(env, "TRUSS_RATE_LIMIT_ANONYMOUS", 200);
  const consoleMax = perMinute(env, "TRUSS_RATE_LIMIT_CONSOLE", 1000);
  const dataMax = perMinute(env, "TRUSS_RATE_LIMIT_DATA", 3000);

  const limiter = (limitFor, keyFor, options = {}) => rateLimit({
    windowMs: WINDOW_MS,
    limit: limitFor,
    keyGenerator: keyFor,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again later." },
    skip: (req) => disabled || limitFor(req) === 0,
    ...options,
  });
  const perUser = (req) => (signedInAs(req) ? `user:${signedInAs(req)}` : address(req));

  return {
    // Kubernetes checks health from an address that visitors can share, and restarts an API that answers 429.
    console: limiter((req) => (signedInAs(req) ? consoleMax : anonymous), perUser, {
      skip: (req) => disabled || req.originalUrl.split("?")[0] === "/api/health" || (signedInAs(req) ? consoleMax : anonymous) === 0,
    }),
    // Keyed on the address too, because a public key is used by every visitor of an app.
    data: limiter(
      (req) => (verifiedKeyId(req) ? dataMax : anonymous),
      (req) => (verifiedKeyId(req) ? `key:${verifiedKeyId(req)}|${address(req)}` : address(req)),
    ),
    // Sign-up, recovery and sign-in links: always per address.
    credentials: limiter(() => CREDENTIALS_PER_MINUTE, address),
    expensive: limiter(() => EXPENSIVE_PER_MINUTE, perUser),
    admin: limiter(() => EXPENSIVE_PER_MINUTE, address, {
      message: { error: "Too many admin requests. Please try again later." },
      skip: (req) => disabled || req.method === "GET",
    }),
  };
}
