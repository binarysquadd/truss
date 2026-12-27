import { test } from "node:test";
import assert from "node:assert/strict";
import { restorePlan } from "../../src/lib/pitr.js";

const at = new Date("2026-12-27T10:15:30.250Z");

test("an install without the operator is told what to do instead", () => {
  for (const instance of [undefined, "", "demo", "ns/demo; rm -rf /"]) {
    const plan = restorePlan(at, instance);
    assert.equal(plan.supported, false);
    assert.equal(plan.command, undefined);
  }
});

test("an operator install gets a command that restores into a new instance", () => {
  const plan = restorePlan(at, "apps/demo");
  assert.equal(plan.instance, "demo-20261227-101530");
  assert.match(plan.command, /^kubectl get trussinstance demo -n apps /);
  assert.match(plan.command, /restore: \{from: "demo", targetTime: "2026-12-27T10:15:30\.250Z"\}/);
});
