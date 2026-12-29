// Two accounts share one pretend Ory Keto and must never see or touch each other's relationships.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";

let keto, server;
let tuples = [];
const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;
const same = (a, b) => ["namespace", "object", "relation", "subject_id"].every((k) => a[k] === b[k]) && JSON.stringify(a.subject_set) === JSON.stringify(b.subject_set);
const matches = (t, q) => Object.entries(q).every(([k, v]) => ["page_size", "page_token"].includes(k) || (k.startsWith("subject_set.") ? t.subject_set?.[k.slice(12)] : t[k]) === v);
const known = (t) => t.namespace === "Project";

before(async () => {
  const fake = express();
  fake.use(express.json());
  fake.get("/namespaces", (_req, res) => res.json({ namespaces: [{ name: "Project" }] }));
  fake.get("/relation-tuples", (req, res) => {
    const found = tuples.filter((t) => matches(t, req.query));
    const [start, size] = [Number(req.query.page_token || 0), Number(req.query.page_size)];
    res.json({ relation_tuples: found.slice(start, start + size), next_page_token: start + size < found.length ? String(start + size) : "" });
  });
  fake.post("/relation-tuples/check", (req, res) => { const allowed = tuples.some((t) => same(t, req.body)); res.status(allowed ? 200 : 403).json({ allowed }); });
  fake.get("/relation-tuples/expand", (req, res) => res.json({ type: "union", tuple: { namespace: "", object: "", relation: "", subject_set: { namespace: req.query.namespace, object: req.query.object, relation: req.query.relation } }, children: [] }));
  fake.put("/admin/relation-tuples", (req, res) => (known(req.body) ? (tuples.push(req.body), res.status(201).json(req.body)) : res.status(404).json({ error: { message: "Unknown namespace" } })));
  fake.delete("/admin/relation-tuples", (req, res) => { tuples = tuples.filter((t) => !matches(t, req.query)); res.status(204).end(); });
  fake.patch("/admin/relation-tuples", (req, res) => {
    for (const { action, relation_tuple: t } of req.body) { if (action === "insert") tuples.push(t); else tuples = tuples.filter((x) => !same(x, t)); }
    res.status(204).end();
  });
  keto = await listen(fake);
  Object.assign(process.env, { KETO_READ_URL: at(keto), KETO_WRITE_URL: at(keto) });
  const app = express();
  app.use(express.json(), (req, _res, next) => { const who = req.get("x-who"); if (who) req.tenant = { id: who, email: `${who}@x.test`, isAdmin: who !== "member" }; next(); });
  app.use((await import("../../src/routes/keto.js")).router);
  server = await listen(app);
});
beforeEach(() => { tuples = []; });
after(() => { server.close(); keto.close(); });

const as = (who) => async (method, path, body) => {
  const res = await fetch(`${at(server)}/api/keto${path}`, { method, headers: { "content-type": "application/json", ...(who ? { "x-who": who } : {}) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const [ada, eve, member, nobody] = ["ada", "eve", "member", null].map(as);
const doc = (extra = {}) => ({ namespace: "Project", object: "plans", relation: "editors", subject_id: "bob", ...extra });

test("signed-out people get nothing, and only administrators write", async () => {
  const writes = [["PUT", "/relation-tuples", doc()], ["DELETE", "/relation-tuples?namespace=Project&object=plans&relation=editors&subject_id=bob"], ["POST", "/relation-tuples/batch-delete", { tuples: [doc()] }], ["POST", "/relation-tuples/import", { tuples: [doc()] }]];
  const reads = [["GET", "/relation-tuples"], ["GET", "/namespaces"], ["GET", "/subject-tuples/bob"], ["GET", "/expand?namespace=Project&object=a&relation=b"], ["POST", "/check", doc()], ["POST", "/batch-check", { checks: [doc()] }], ["POST", "/who-can-access", { namespace: "Project", object: "plans" }]];
  for (const [m, p, b] of writes) assert.ok([401, 403].includes((await nobody(m, p, b)).status), p);
  for (const [m, p, b] of reads) assert.equal((await nobody(m, p, b)).status, 401, p);
  for (const [m, p, b] of writes) assert.equal((await member(m, p, b)).status, 403, p);
  for (const [m, p, b] of reads) assert.equal((await member(m, p, b)).status, 200, p);
});

test("the same object name in two accounts is two objects", async () => {
  assert.equal((await ada("PUT", "/relation-tuples", doc())).status, 201);
  assert.equal((await ada("POST", "/check", doc())).body.allowed, true);
  assert.equal((await eve("POST", "/check", doc())).body.allowed, false);
  for (const path of ["/relation-tuples", "/relation-tuples?namespace=Project&object=plans", "/subject-tuples/bob"]) {
    assert.deepEqual((await ada("GET", path)).body.relation_tuples, [doc()], path);
    assert.deepEqual((await eve("GET", path)).body.relation_tuples, [], path);
  }
  assert.deepEqual((await ada("POST", "/who-can-access", { namespace: "Project", object: "plans" })).body.access, { editors: [{ subject_id: "bob" }] });
  assert.deepEqual((await eve("POST", "/who-can-access", { namespace: "Project", object: "plans" })).body.access, {});
  await eve("DELETE", "/relation-tuples?namespace=Project&object=plans&relation=editors&subject_id=bob");
  await eve("POST", "/relation-tuples/batch-delete", { tuples: [doc()] });
  assert.equal(tuples.length, 1);
  assert.equal((await ada("POST", "/relation-tuples/batch-delete", { tuples: [doc()] })).body.deleted, 1);
  assert.equal(tuples.length, 0);
});

test("a delete without every part is refused", async () => {
  await ada("PUT", "/relation-tuples", doc());
  for (const query of ["", "?namespace=Project", "?namespace=Project&relation=editors&subject_id=bob", "?namespace=Project&object=plans&relation=editors"]) {
    assert.equal((await eve("DELETE", `/relation-tuples${query}`)).status, 400, query);
  }
  assert.equal(tuples.length, 1);
});

test("groups work, and the account's prefix never shows", async () => {
  const group = doc({ subject_id: undefined, subject_set: { namespace: "Project", object: "team", relation: "members" } });
  await ada("PUT", "/relation-tuples", group);
  assert.deepEqual((await ada("GET", "/relation-tuples")).body.relation_tuples[0].subject_set, group.subject_set);
  assert.ok(!JSON.stringify((await ada("GET", "/expand?namespace=Project&object=plans&relation=editors")).body).includes("t_ada__"));
});

test("own relationships are found behind many of someone else's", async () => {
  tuples = Array.from({ length: 700 }, (_, i) => doc({ object: `t_eve__${i}` })).concat(doc({ object: "t_ada__mine" }));
  assert.deepEqual((await ada("GET", "/relation-tuples")).body.relation_tuples.map((t) => t.object), ["mine"]);
});

test("import keeps good rows and explains bad ones", async () => {
  const r = await ada("POST", "/relation-tuples/import", { tuples: [doc(), doc({ namespace: "Nope" }), { object: "x" }, doc({ subject_set: { namespace: "Project", object: "a" } })] });
  assert.deepEqual([r.body.imported, r.body.failed, r.body.errors.map((e) => e.row)], [1, 3, [2, 3, 4]]);
  assert.equal((await ada("POST", "/relation-tuples/import", { tuples: Array(501).fill(doc()) })).status, 400);
});

test("an unknown namespace is explained, not swallowed", async () => {
  const r = await ada("PUT", "/relation-tuples", doc({ namespace: "Nope" }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /namespace does not exist/);
});
