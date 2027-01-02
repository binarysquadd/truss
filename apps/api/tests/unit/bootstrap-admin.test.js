import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";

let kratos, dir, bootstrapAdmin, identities, fail;
const logged = [];

before(async () => {
  const fake = express();
  fake.use(express.json());
  fake.get("/admin/identities", (_req, res) => res.json(identities));
  fake.post("/admin/identities", (req, res) => {
    if (fail-- > 0) return res.status(503).json({ error: { message: "not ready" } });
    identities.push(req.body);
    return res.status(201).json({ id: "1" });
  });
  kratos = await new Promise((r) => { const s = fake.listen(0, "127.0.0.1", () => r(s)); });
  process.env.KRATOS_ADMIN_URL = `http://127.0.0.1:${kratos.address().port}`;
  delete process.env.TRUSS_BOOTSTRAP_ADMIN_PASSWORD;
  ({ bootstrapAdmin } = await import("../../src/lib/bootstrap-admin.js"));
});
beforeEach(async () => { identities = []; fail = 0; logged.length = 0; dir = await mkdtemp(path.join(os.tmpdir(), "truss-admin-")); });
after(() => kratos.close());

const created = () => identities[0]?.credentials.password.config.password;
const note = (...args) => logged.push(JSON.stringify(args));
const run = (options) => bootstrapAdmin({ dir, retryMs: 1, log: { warn: note, error: note }, ...options });

test("a generated password goes to a private file, never to the log", async () => {
  await run();
  const file = path.join(dir, "initial-admin-password");
  assert.ok(created().length >= 16);
  assert.equal((await readFile(file, "utf8")).trim(), created());
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(logged.some((l) => l.includes(file)), "the log says where to look");
  assert.ok(!logged.some((l) => l.includes(created())));
});

test("a password that was set is used, and not written or logged", async () => {
  await run({ password: "chosen-by-the-owner" });
  assert.equal(created(), "chosen-by-the-owner");
  await assert.rejects(stat(path.join(dir, "initial-admin-password")));
  assert.ok(!logged.some((l) => l.includes("chosen-by-the-owner")));
});

test("a retry keeps the password already in the file", async () => {
  fail = 2;
  await run();
  assert.equal(identities.length, 1);
  assert.equal((await readFile(path.join(dir, "initial-admin-password"), "utf8")).trim(), created());
});

test("nobody is locked out when the file cannot be written: no admin is created and the log says what to do", async () => {
  const notADir = path.join(dir, "file");
  await writeFile(notADir, "");
  await run({ dir: notADir });
  assert.equal(identities.length, 0);
  assert.ok(logged.some((l) => l.includes("TRUSS_BOOTSTRAP_ADMIN_PASSWORD")));
});

test("existing accounts are left alone", async () => {
  identities = [{ id: "someone" }];
  await run();
  assert.equal(identities.length, 1);
  await assert.rejects(stat(path.join(dir, "initial-admin-password")));
  await rm(dir, { recursive: true });
});
