import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { storageTarget, signedStorageProxy } from "../../src/lib/storage-links.js";

const BASE = "http://rustfs:9000";
const SIG = "X-Amz-Signature=abc";

test("a signed link maps to the same path on storage", () => {
  const t = storageTarget(`/api/storage/signed/b/a%20b%2Fc.txt?${SIG}&x=1`, BASE);
  assert.equal(t.href, `http://rustfs:9000/b/a%20b%2Fc.txt?${SIG}&x=1`);
});

test("links without a signature, or for another host, are refused", () => {
  for (const u of ["/api/storage/signed/b/k", "/api/storage/signed/b/k?X-Amz-Signature=", `/api/storage/other?${SIG}`]) {
    assert.equal(storageTarget(u, BASE), null, u);
  }
  assert.equal(storageTarget(`/api/storage/signed//evil.example/k?${SIG}`, BASE).host, "rustfs:9000");
  assert.equal(storageTarget(`/api/storage/signed/@evil.example/k?${SIG}`, BASE).host, "rustfs:9000");
});

test("unsigned and unsupported requests never reach storage", async () => {
  const app = express();
  app.use(signedStorageProxy);
  const server = http.createServer(app).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/storage/signed/b/k`;
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(`${url}?${SIG}`, { method: "DELETE" })).status, 405);
  assert.equal((await fetch(url, { method: "OPTIONS" })).status, 204);
  server.close();
});
