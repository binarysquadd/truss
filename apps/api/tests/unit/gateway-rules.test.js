// How stored gateway rules become Oathkeeper's rules, and what is refused.
import test from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env, { TRUSS_PUBLIC_URL: "https://console.example.org", KRATOS_PUBLIC_URL: "http://kratos:4433", GATEWAY_ALLOWED_UPSTREAMS: "10.0.0.5:8080" });
const { assertSafeAddresses, buildRules, parseMatchUrl, ruleFromRow, toOathkeeperRule } = await import("../../src/lib/gateway-rules.js");

const HOST = "https://93.184.216.34";
const rule = (over = {}) => ({
  id: "api", match: { url: `${HOST}/v1/<**>`, methods: ["get"] }, authenticators: [{ handler: "anonymous" }], authorizer: { handler: "allow" },
  mutators: [{ handler: "noop" }], upstream: { url: "http://93.184.216.34:8080", junk: 1 }, ...over,
});

test("a rule gets its tenant in the ID and only the fields Oathkeeper knows", () => {
  const { description, ...built } = toOathkeeperRule("t1", rule());
  assert.deepEqual(built, {
    id: "t1:api", match: { url: `${HOST}/v1/<.*>`, methods: ["GET"] }, authenticators: [{ handler: "anonymous" }], authorizer: { handler: "allow" },
    mutators: [{ handler: "noop" }], errors: [], upstream: { url: "http://93.184.216.34:8080/", preserve_host: false, strip_path: "" },
  });
  assert.notEqual(description, toOathkeeperRule("t1", rule({ authorizer: { handler: "deny" } })).description);
});

test("match URLs: globs, the dashboard's outer brackets, and safe patterns", () => {
  assert.equal(parseMatchUrl("<https://API.example.com/public/<**>>").pattern, "https://api.example.com/public/<.*>");
  assert.equal(parseMatchUrl("http://a.com").pattern, "http://a.com/");
  assert.equal(parseMatchUrl("http://a.com:81/u/<*>/<(x|y)>/<[0-9]{1,3}>").pattern, "http://a.com:81/u/<[^/]+>/<(x|y)>/<[0-9]{1,3}>");
  for (const bad of ["", "a.com/x", "http://<.*>/x", "http://a.com/<", "http://a.com/<(>", "http://a.com/<(a+)+>", "http://a.com/<[z-a]>", "http://a.com/<*?>", "http://a.com/x?y=1", "http://a.com/<.*.*.*>/<.*.*>"]) {
    assert.throws(() => parseMatchUrl(bad), Error, bad);
  }
});

test("a rule that is not complete, or is for the console's address, is refused", () => {
  const refused = (over, why) => assert.throws(() => toOathkeeperRule("t1", rule(over)), why);
  refused({ match: { url: "http://console.example.org/<**>", methods: ["GET"] } }, /Truss console/);
  refused({ match: { url: `${HOST}/`, methods: [] } }, /HTTP method/);
  refused({ authorizer: {} }, /authorizer/);
  refused({ authenticators: [] }, /authenticator/);
  refused({ mutators: [{ handler: "id_token" }] }, /turned on/);
  refused({ upstream: {} }, /upstream/);
  refused({ id: "a:b" }, /rule ID/);
});

test("private addresses are refused unless the server owner allows them", async () => {
  await assertSafeAddresses(rule());
  await assertSafeAddresses(rule({ upstream: { url: "http://10.0.0.5:8080/app" } }));
  const session = (url) => rule({ authenticators: [{ handler: "cookie_session", config: { check_session_url: url } }] });
  await assertSafeAddresses(session("http://kratos:4433/sessions/whoami"));
  for (const bad of [rule({ upstream: { url: "http://10.0.0.5:9090" } }), rule({ upstream: { url: "http://169.254.169.254/" } }), session("http://127.0.0.1:4434/admin/identities"), rule({ match: { url: "http://127.0.0.1/" } })]) {
    await assert.rejects(assertSafeAddresses(bad), /private/);
  }
});

const row = (tenant_id, rule_id, match_url, over = {}) => ({
  tenant_id, rule_id, match_url, match_methods: ["GET"], authenticator: [{ handler: "noop" }], authorizer: { handler: "allow" }, mutator: [{ handler: "noop" }], upstream_url: "http://93.184.216.34", ...over,
});

test("a host belongs to the first tenant, and bad rows are left out", async () => {
  const rows = [row("a", "one", "http://a.com/x"), row("b", "steal", "http://A.com/<**>"), row("b", "mine", "http://b.com/"), row("b", "old", "http://b.com/old", { authorizer: [] }), row("c", "bad", "http://c.com/<(((>")];
  const { content, skipped } = await buildRules({ query: async () => ({ rows }) });
  assert.deepEqual(content.map((r) => r.id), ["a:one", "b:mine"]);
  assert.deepEqual(skipped.map((s) => s.ruleId), ["steal", "old", "bad"]);
});

test("the authorizer and the upstream options come back as they were sent", () => {
  const back = ruleFromRow(row("a", "one", "http://a.com/", { upstream_options: { strip_path: "/api" } }));
  assert.deepEqual([back.authorizer, back.upstream], [{ handler: "allow" }, { url: "http://93.184.216.34", strip_path: "/api" }]);
  assert.deepEqual(ruleFromRow(row("a", "one", "http://a.com/", { authorizer: [] })).authorizer, {});
});
