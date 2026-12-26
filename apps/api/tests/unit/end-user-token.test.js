import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from "jose";
import { createVerifier, tokenConfig, verifyEndUser } from "../../src/lib/end-user-token.js";

const SECRET = "a-test-secret-that-is-long-enough-1234";
const hmac = new TextEncoder().encode(SECRET);
const sign = (claims, key, header, exp = "5m") => {
  const jwt = new SignJWT(claims).setProtectedHeader(header);
  return (exp ? jwt.setExpirationTime(exp) : jwt).sign(key);
};

test("accepts a properly signed token", async () => {
  const claims = await createVerifier({ secret: SECRET })(await sign({ sub: "alice" }, hmac, { alg: "HS256" }));
  assert.equal(claims.sub, "alice");
});

test("rejects forged, unsigned, expired and incomplete tokens", async () => {
  const verify = createVerifier({ secret: SECRET });
  const wrongKey = new TextEncoder().encode("another-secret-that-is-long-enough-99");
  const bad = {
    "made-up signature": `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from('{"sub":"alice","exp":9999999999}').toString("base64url")}.x`,
    "alg none": new UnsecuredJWT({ sub: "alice" }).setExpirationTime("5m").encode(),
    "wrong key": await sign({ sub: "alice" }, wrongKey, { alg: "HS256" }),
    expired: await sign({ sub: "alice" }, hmac, { alg: "HS256" }, Math.floor(Date.now() / 1000) - 60),
    "no expiry": await sign({ sub: "alice" }, hmac, { alg: "HS256" }, null),
    "no subject": await sign({}, hmac, { alg: "HS256" }),
    "machine token": await sign({ sub: "alice", client_id: "alice" }, hmac, { alg: "HS256" }),
    "not a token": "hello",
  };
  for (const [name, token] of Object.entries(bad)) await assert.rejects(verify(token), undefined, name);
});

test("checks issuer and audience when they are set", async () => {
  const verify = createVerifier({ secret: SECRET, issuer: "https://id.example.com", audience: "app-a, app-b" });
  const make = (iss, aud) => sign({ sub: "alice", iss, aud }, hmac, { alg: "HS256" });
  assert.equal((await verify(await make("https://id.example.com", "app-b"))).sub, "alice");
  await assert.rejects(async () => verify(await make("https://evil.example.com", "app-b")));
  await assert.rejects(async () => verify(await make("https://id.example.com", "app-c")));
});

test("verifies against a JWKS, and never accepts the public key as an HMAC secret", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const server = http.createServer((_req, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ keys: [jwk] })));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const verify = createVerifier({ jwksUrl: `http://127.0.0.1:${server.address().port}/jwks` });
    assert.equal((await verify(await sign({ sub: "alice" }, privateKey, { alg: "RS256", kid: "k1" }))).sub, "alice");
    const other = await generateKeyPair("RS256");
    await assert.rejects(async () => verify(await sign({ sub: "alice" }, other.privateKey, { alg: "RS256", kid: "k1" })));
    await assert.rejects(async () => verify(await sign({ sub: "alice" }, new TextEncoder().encode(jwk.n), { alg: "HS256", kid: "k1" })));
  } finally {
    server.close();
  }
});

test("rejects every token when nothing is configured", async () => {
  await assert.rejects(async () => createVerifier(tokenConfig({}, ""))(await sign({ sub: "alice" }, hmac, { alg: "HS256" })), /no token signing key/);
});

test("trusts the bundled OAuth2 server only when no other key source is set", () => {
  assert.equal(tokenConfig({}, "http://hydra:4444/").jwksUrl, "http://hydra:4444/.well-known/jwks.json");
  assert.equal(tokenConfig({ TRUSS_JWT_SECRET: SECRET }, "http://hydra:4444").jwksUrl, "");
  assert.throws(() => tokenConfig({ TRUSS_JWT_SECRET: "short" }, ""), /at least 32/);
});

test("the middleware skips service keys and anonymous calls", async () => {
  for (const req of [{ headers: {}, apiKey: { keyType: "anon" } }, { headers: { authorization: "Bearer junk" }, apiKey: { keyType: "service_role" } }]) {
    let passed = false;
    await verifyEndUser(req, {}, () => { passed = true; });
    assert.ok(passed);
    assert.equal(req.endUser, undefined);
  }
});
