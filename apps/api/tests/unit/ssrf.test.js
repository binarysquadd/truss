import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicUrl, fetchPublic, publicLookup } from "../../src/lib/ssrf.js";

test("private addresses are refused in every notation", async () => {
  for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "[::1]", "[fd00::1]", "[febf::1]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "2130706433"]) {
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
