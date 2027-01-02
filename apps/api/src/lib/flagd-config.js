// Turns the flags stored in Postgres into flagd's configuration.
import { rebuildFile } from "./shared-file.js";
import logger from "./logger.js";

const log = logger.child({ module: "flagd" });

export const FLAGD_CONFIG_PATH = (process.env.FLAGD_CONFIG_PATH || "").trim();

const CONDITIONS = new Set(["==", "===", "!=", "!==", "<", "<=", ">", ">=", "!", "!!", "and", "or", "in", "all", "some", "none", "starts_with", "ends_with", "sem_ver"]);
const OPERATORS = new Set([...CONDITIONS, "if", "fractional", "var", "missing", "missing_some", "cat", "substr", "map", "filter", "reduce", "merge", "max", "min", "+", "-", "*", "/", "%"]);
const MAX_NODES = 5000;
let lastSkipped = "[]";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isEmpty = (v) => v == null || (typeof v === "object" && Object.keys(v).length === 0);

/** All tenants share one flagd, so a flag's key there starts with its tenant. */
export const flagdKey = (tenantId, key) => `${tenantId}:${key}`;

/** The dashboard sends variants as [{ key, value }]; flagd needs { key: value }. */
export function variantsObject(variants) {
  if (!Array.isArray(variants)) return variants;
  return Object.fromEntries(variants.filter((v) => v?.key).map((v) => [v.key, v.value]));
}

// The dashboard's text boxes send numbers, booleans and objects as strings.
function typedValue(type, value) {
  if (type === "string") return typeof value === "string" ? value : undefined;
  let parsed = value;
  if (typeof value === "string") { try { parsed = JSON.parse(value); } catch { return undefined; } }
  if (type === "object") return isObject(parsed) ? parsed : undefined;
  return typeof parsed === type ? parsed : undefined;
}

// Checks the operators and replaces {"$ref": "<segment>"} with the tenant's own segment. No segments = check only.
export function resolveRule(rule, segments, state = { nodes: 0 }, depth = 0) {
  if (++state.nodes > MAX_NODES || depth > 50) throw new Error("the targeting rules are too large, or a segment refers to itself");
  if (Array.isArray(rule)) return rule.map((r) => resolveRule(r, segments, state, depth + 1));
  if (!isObject(rule)) return rule;
  const keys = Object.keys(rule);
  if (keys.length !== 1) throw new Error("each targeting rule needs exactly one operator");
  const [op] = keys;
  if (op === "$ref") {
    if (!segments) return rule;
    const segment = segments.get(rule.$ref);
    if (isEmpty(segment)) throw new Error(`segment '${rule.$ref}' does not exist or is empty`);
    return resolveRule(segment, segments, state, depth + 1);
  }
  if (!OPERATORS.has(op)) throw new Error(`'${op}' is not a targeting operator`);
  return { [op]: resolveRule(rule[op], segments, state, depth + 1) };
}

/** The variant an enabled flag serves when it has no targeting rules. */
export const servedVariant = (variants, defaultVariant) => Object.keys(variants).find((k) => k !== defaultVariant) || defaultVariant;

// Stored as JsonLogic, as the arguments of an "if", or as the dashboard's { rules, fallbackVariant }.
function storedRule(targeting) {
  if (Array.isArray(targeting)) return targeting.length ? { rule: { if: targeting } } : {};
  if (isObject(targeting) && "rules" in targeting) return { ...storedRule(targeting.rules), fallback: targeting.fallbackVariant };
  return isEmpty(targeting) ? {} : { rule: targeting };
}

export const hasTargeting = (flag) => Boolean(storedRule(flag.targeting).rule);

/** One flag in flagd's format. Throws when flagd could not use it. */
export function toFlagdFlag(flag, segments, rolloutPct = 100) {
  const stored = variantsObject(flag.variants);
  if (!isObject(stored) || isEmpty(stored)) throw new Error("a flag needs at least one variant");
  const variants = Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, typedValue(flag.flag_type, value)]));
  const wrong = Object.keys(variants).find((key) => variants[key] === undefined);
  if (wrong !== undefined) throw new Error(`the value of variant '${wrong}' is not a valid ${flag.flag_type}`);
  const isVariant = (name) => Object.hasOwn(variants, name);
  const fixed = flag.default_variant;
  if (!isVariant(fixed)) throw new Error(`the default variant '${fixed}' is not one of the variants`);
  if (!["ENABLED", "DISABLED"].includes(flag.state)) throw new Error("state must be ENABLED or DISABLED");

  const served = servedVariant(variants, fixed);
  const { rule, fallback } = storedRule(flag.targeting);
  let targeting = rule && resolveRule(rule, segments);
  // The dashboard's rule builder only says who matches, not which variant they get
  if (targeting && (!isObject(targeting) || CONDITIONS.has(Object.keys(targeting)[0]))) {
    targeting = { if: [targeting, served, isVariant(fallback) ? fallback : fixed] };
  }
  const weight = Math.round(Math.min(100, Math.max(0, Number(rolloutPct))) * 100);
  if (weight === 0) targeting = undefined;
  else if (weight < 10000) {
    const inRollout = { "==": [{ fractional: [["in", weight], ["out", 10000 - weight]] }, "in"] };
    targeting = { if: [inRollout, targeting || served, fixed] };
  }
  return {
    state: flag.state,
    variants,
    defaultVariant: targeting || weight === 0 ? fixed : served,
    ...(targeting ? { targeting } : {}),
    ...(isEmpty(flag.metadata) ? {} : { metadata: flag.metadata }),
  };
}

/** Builds the configuration of one tenant, or of every tenant when tenantId is not given. */
export async function buildFlagdConfig(db, tenantId) {
  const where = tenantId === undefined ? "WHERE tenant_id IS NOT NULL" : "WHERE tenant_id = $1";
  const params = tenantId === undefined ? [] : [tenantId];
  const { rows: flags } = await db.query(`SELECT * FROM truss_internal.feature_flags ${where} ORDER BY tenant_id, flag_key`, params);
  const { rows: segments } = await db.query(`SELECT tenant_id, segment_key, rules FROM truss_internal.flag_segments ${where}`, params);
  const { rows: rollouts } = await db.query(`SELECT tenant_id, flag_key, rollout_pct FROM truss_internal.flag_environments ${where} AND environment = 'production'`, params);

  const segmentsOf = new Map();
  for (const s of segments) {
    if (!segmentsOf.has(s.tenant_id)) segmentsOf.set(s.tenant_id, new Map());
    segmentsOf.get(s.tenant_id).set(s.segment_key, s.rules);
  }
  const rolloutOf = new Map(rollouts.map((r) => [flagdKey(r.tenant_id, r.flag_key), r.rollout_pct]));

  const built = {};
  const skipped = [];
  for (const flag of flags) {
    const key = flagdKey(flag.tenant_id, flag.flag_key);
    try {
      built[tenantId === undefined ? key : flag.flag_key] = toFlagdFlag(flag, segmentsOf.get(flag.tenant_id) || new Map(), rolloutOf.get(key));
    } catch (err) {
      skipped.push({ tenantId: flag.tenant_id, flagKey: flag.flag_key, reason: err.message });
    }
  }
  return { content: { $schema: "https://flagd.dev/schema/v0/flags.json", flags: built }, skipped };
}

/** Writes every tenant's flags to the file flagd watches. */
export async function syncFlagdFile(pool) {
  const built = await rebuildFile(pool, FLAGD_CONFIG_PATH, async (client) => {
    const config = await buildFlagdConfig(client);
    // GET /api/flags/status asks flagd for this one
    config.content.flags["truss-healthcheck"] = { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "on" };
    return config;
  });
  const skipped = JSON.stringify(built.skipped);
  if (skipped !== lastSkipped && built.skipped.length) log.warn({ skipped: built.skipped }, "some flags are not valid and were left out of flagd");
  lastSkipped = skipped;
  return built;
}
