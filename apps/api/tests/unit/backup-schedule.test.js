import test from "node:test";
import assert from "node:assert/strict";
import { lastDueSlot, parseSchedule } from "../../src/lib/backups.js";

const at = (iso) => new Date(iso);
const slot = (frequency, hour, now) => lastDueSlot({ frequency, hour }, at(now)).toISOString();

test("hourly is due at the top of the current hour", () => {
  assert.equal(slot("hourly", 3, "2026-12-26T10:42:11Z"), "2026-12-26T10:00:00.000Z");
});

test("daily is due today once the hour has passed, otherwise yesterday", () => {
  assert.equal(slot("daily", 3, "2026-12-26T03:00:00Z"), "2026-12-26T03:00:00.000Z");
  assert.equal(slot("daily", 3, "2026-12-26T02:59:59Z"), "2026-12-25T03:00:00.000Z");
  assert.equal(slot("daily", 23, "2027-01-01T01:00:00Z"), "2026-12-31T23:00:00.000Z");
});

test("weekly is due on Sunday", () => {
  assert.equal(slot("weekly", 3, "2026-12-26T10:00:00Z"), "2026-12-20T03:00:00.000Z"); // Saturday
  assert.equal(slot("weekly", 3, "2026-12-27T04:00:00Z"), "2026-12-27T03:00:00.000Z"); // Sunday, after
  assert.equal(slot("weekly", 3, "2026-12-27T02:00:00Z"), "2026-12-20T03:00:00.000Z"); // Sunday, before
});

test("schedule input is checked", () => {
  assert.deepEqual(parseSchedule({ enabled: true, frequency: "daily", hour: 0, retention_days: 1, extra: 1 }), { enabled: true, frequency: "daily", hour: 0, retention_days: 1 });
  for (const bad of [{ frequency: "yearly" }, { hour: 24 }, { hour: 1.5 }, { retention_days: 0 }, { retention_days: "x" }]) {
    assert.throws(() => parseSchedule(bad));
  }
});
