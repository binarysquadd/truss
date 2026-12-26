import { test } from "node:test";
import assert from "node:assert/strict";
import { pgToolPath } from "../../src/lib/pg-tools.js";

test("picks the client that matches the server, else the next newer one", () => {
  const all = () => true;
  assert.equal(pgToolPath("pg_dump", 16, all), "/usr/libexec/postgresql16/pg_dump");
  assert.equal(pgToolPath("pg_dump", 18, all), "/usr/libexec/postgresql18/pg_dump");
  assert.equal(pgToolPath("pg_dump", 14, all), "/usr/libexec/postgresql16/pg_dump");
  assert.equal(pgToolPath("psql", 16, (f) => f.includes("17")), "/usr/libexec/postgresql17/psql");
});

test("falls back to PATH outside the image", () => {
  assert.equal(pgToolPath("pg_dump", 16, () => false), "pg_dump");
});
