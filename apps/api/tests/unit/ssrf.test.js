import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicUrl, assertReceiverUrl, fetchPublic, publicLookup } from "../../src/lib/ssrf.js";

test("private addresses are refused in every notation", async () => {
  for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "[::1]", "[fd00::1]", "[febf::1]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "2130706433", "127.1", "192.88.99.1", "203.0.113.9", "[::127.0.0.1]", "[2002:7f00:1::]", "[2001:0:1::1]", "[2001:db8::1]", "[64:ff9b::7f00:1]", "[3fff::1]"]) {
    await assert.rejects(assertPublicUrl(`http://${host}/`), /private\/reserved/, host);
  }
});

test("public addresses and only http(s) are accepted", async () => {
  await assertPublicUrl("https://1.1.1.1/");
  await assertPublicUrl("http://[2606:4700:4700::1111]/");
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /http\/https/);
});

test("the socket lookup refuses a name that resolves to a private address", async () => {
  const err = await new Promise((resolve) => publicLookup("localhost", {}, resolve));
  assert.match(err.message, /private\/reserved/);
});

test("fetchPublic refuses internal targets", async () => {
  await assert.rejects(fetchPublic("http://localhost:1/"), /private\/reserved/);
});

test("a private receiver works only when an administrator allowed that host and port", async () => {
  process.env.DELIVERY_ALLOWED_HOSTS = "worker:3000, 127.0.0.1:8080";
  try {
    await assertReceiverUrl("http://127.0.0.1:8080/x");
    await assertReceiverUrl("http://worker:3000/");
    await assert.rejects(assertReceiverUrl("http://127.0.0.1:8081/"), /private\/reserved/);
    await assert.rejects(assertPublicUrl("http://127.0.0.1:8080/"), /private\/reserved/);
    await assert.rejects(assertReceiverUrl("http://me:pw@worker:3000/"), /credentials/i);
  } finally { delete process.env.DELIVERY_ALLOWED_HOSTS; }
});
