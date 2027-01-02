// How stored flags become flagd's configuration.
import test from "node:test";
import assert from "node:assert/strict";
import { flagdKey, hasTargeting, resolveRule, toFlagdFlag } from "../../src/lib/flagd-config.js";

const flag = (over = {}) => ({ flag_type: "boolean", variants: { on: true, off: false }, default_variant: "off", targeting: [], state: "ENABLED", ...over });
const isPro = { "==": [{ var: "plan" }, "pro"] };

test("an enabled flag serves its other variant, like the Postgres evaluation", () => {
  assert.deepEqual(toFlagdFlag(flag()), { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "on" });
  assert.equal(toFlagdFlag(flag({ state: "DISABLED" })).state, "DISABLED");
});

test("the dashboard's variant list and text values get the right types", () => {
  const number = flag({ flag_type: "number", variants: [{ key: "low", value: "10" }, { key: "high", value: 100 }], default_variant: "low" });
  assert.deepEqual(toFlagdFlag(number).variants, { low: 10, high: 100 });
  const object = flag({ flag_type: "object", variants: [{ key: "default", value: "{}" }], default_variant: "default" });
  assert.deepEqual(toFlagdFlag(object).variants, { default: {} });
});

test("all the stored forms of targeting work", () => {
  const rule = { if: [isPro, "on", "off"] };
  assert.deepEqual(toFlagdFlag(flag({ targeting: rule })).targeting, rule);
  assert.deepEqual(toFlagdFlag(flag({ targeting: [isPro, "on", "off"] })).targeting, rule);
  assert.deepEqual(toFlagdFlag(flag({ targeting: { rules: isPro, fallbackVariant: "" } })).targeting, rule);
  assert.equal(toFlagdFlag(flag({ targeting: { rules: isPro } })).defaultVariant, "off");
  for (const empty of [[], {}, null, { rules: null, fallbackVariant: "off" }]) assert.equal(hasTargeting({ targeting: empty }), false);
});

test("a percentage keeps the default for everyone else", () => {
  const half = toFlagdFlag(flag(), new Map(), 12.5);
  assert.deepEqual(half.targeting, { if: [{ "==": [{ fractional: [["in", 1250], ["out", 8750]] }, "in"] }, "on", "off"] });
  assert.equal(half.defaultVariant, "off");
  const none = toFlagdFlag(flag({ targeting: isPro }), new Map(), 0);
  assert.deepEqual([none.defaultVariant, none.targeting], ["off", undefined]);
});

test("segments are copied in, and only from the map given", () => {
  const segments = new Map([["beta", isPro], ["loop", { $ref: "loop" }]]);
  assert.deepEqual(toFlagdFlag(flag({ targeting: { if: [{ $ref: "beta" }, "on", "off"] } }), segments).targeting, { if: [isPro, "on", "off"] });
  assert.throws(() => resolveRule({ $ref: "other" }, segments), /does not exist/);
  assert.throws(() => resolveRule({ $ref: "loop" }, segments), /refers to itself/);
});

test("a flag flagd could not use is refused", () => {
  assert.throws(() => toFlagdFlag(flag({ default_variant: "nope" })), /default variant 'nope'/);
  assert.throws(() => toFlagdFlag(flag({ variants: {} })), /at least one variant/);
  assert.throws(() => toFlagdFlag(flag({ variants: { on: "yes", off: false } })), /'on' is not a valid boolean/);
  assert.throws(() => toFlagdFlag(flag({ targeting: { if: [{ hack: [] }, "on", "off"] } }), null), /'hack' is not a targeting operator/);
  assert.throws(() => toFlagdFlag(flag({ state: "MAYBE" })), /state/);
});

test("the same key in two tenants is two flags", () => {
  assert.notEqual(flagdKey("a", "x"), flagdKey("b", "x"));
});
