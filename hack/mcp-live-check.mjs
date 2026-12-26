#!/usr/bin/env node
/**
 * Runs the MCP tools against a live Truss instance through the hosted HTTP transport.
 * Creates and removes one table (mcp_live_check). Use a throwaway instance.
 *
 *   TRUSS_API_KEY=truss_sk_... MCP_URL=http://localhost:8765/mcp node hack/mcp-live-check.mjs
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL(process.env.MCP_URL || "http://localhost:8765/mcp");
const headers = { authorization: `Bearer ${process.env.TRUSS_API_KEY}` };
const client = new Client({ name: "live-check", version: "1" });
await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));

let failed = 0;
const raw = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { error: Boolean(r.isError), text: r.content[0].text };
};
const run = async (name, args) => {
  const r = await raw(name, args);
  if (r.error) throw new Error(r.text);
  return JSON.parse(r.text);
};
const check = async (label, fn) => {
  try { await fn(); console.log(`ok    ${label}`); } catch (e) { failed++; console.log(`FAIL  ${label}: ${e.message.split("\n")[0].slice(0, 200)}`); }
};
const T = "mcp_live_check";
const count = async () => Number((await run("truss_run_sql", { sql: `select count(*) as n from ${T}` })).rows[0].n);

try {
  await check("execute_sql dry run changes nothing", async () => {
    const r = await run("truss_execute_sql", { statements: [{ sql: `create table ${T}(id int primary key, status text)` }] });
    assert.equal(r.committed, false);
    assert.equal((await raw("truss_run_sql", { sql: `select * from ${T}` })).error, true);
  });
  await check("execute_sql applies when dry_run=false", async () => {
    await run("truss_execute_sql", { dry_run: false, statements: [{ sql: `create table ${T}(id int primary key, status text)` }] });
    await run("truss_insert_rows", { table: T, rows: [1, 2, 3].map((id) => ({ id, status: "old" })) });
    assert.equal(await count(), 3);
  });
  await check("run_sql cannot write, whatever the trick", async () => {
    for (const sql of [
      `delete from ${T}`, `delete from ${T}; select 1`, `delete from ${T} /* limit */`, `select 1; delete from ${T}`,
      `with d as (delete from ${T} returning *) select * from d`, `select 1) q; delete from ${T}; --`,
      `explain analyze delete from ${T}`, "commit", `select setval('pg_catalog.x', 1)`,
    ]) assert.equal((await raw("truss_run_sql", { sql })).error, true, sql);
    assert.equal(await count(), 3);
  });
  await check("a dry run cannot be committed from inside", async () => {
    for (const s of ["commit", `delete from ${T}; commit`, "/* x */ end"]) {
      assert.equal((await raw("truss_execute_sql", { statements: [{ sql: `delete from ${T}` }, { sql: s }] })).error, true, s);
    }
    assert.equal(await count(), 3);
  });
  await check("run_sql handles comments, params and row limits", async () => {
    const r = await run("truss_run_sql", { sql: `-- all\nselect id from ${T} where id > $1 order by id; `, params: [0], row_limit: 2 });
    assert.deepEqual([r.rows.map((x) => x.id), r.truncated], [[1, 2], true]);
    await run("truss_run_sql", { sql: "show work_mem" });
  });
  await check("query, update and delete rows", async () => {
    assert.equal((await run("truss_query_table", { table: T, filters: { id: "gt.1" }, order: "id.desc", limit: 1 }))[0].id, 3);
    assert.equal((await raw("truss_delete_rows", { table: T, filters: { status: "eq.old", id: "5" } })).error, true);
    assert.equal(await count(), 3);
    await run("truss_update_rows", { table: T, filters: { id: "eq.1" }, changes: { status: "new" } });
    await run("truss_delete_rows", { table: T, filters: { id: "in.(1,2)" } });
    assert.equal(await count(), 1);
  });
  await check("explain_query with real timings", async () => {
    const r = await run("truss_explain_query", { sql: `select * from ${T}`, analyze: true });
    assert.ok(r.executionTime >= 0 && r.nodes.length > 0);
  });
  await check("create, rotate and revoke an API key", async () => {
    const made = await run("truss_create_api_key", { label: T });
    const id = made.key?.id ?? made.id;
    const rotated = await run("truss_rotate_api_key", { id });
    await run("truss_revoke_api_key", { id: rotated.new_key.id });
    const logs = await run("truss_audit_logs", { resource_type: "api_key", limit: 5 });
    assert.ok(logs.logs.some((l) => l.action === "rotate"));
  });
  const reads = { truss_describe_table: { table: T }, truss_list_identities: { page_size: 2 } };
  for (const name of ["truss_status", "truss_list_modules", "truss_database_schema", "truss_describe_table", "truss_slow_queries", "truss_locks", "truss_connections", "truss_table_health", "truss_performance_advisor", "truss_security_advisor", "truss_list_identities", "truss_list_api_keys", "truss_list_oauth2_clients", "truss_oauth2_discovery", "truss_list_projects", "truss_list_buckets", "truss_list_webhooks", "truss_realtime_status", "truss_gateway_rules", "truss_list_branches", "truss_list_backups", "truss_usage_metrics", "truss_audit_logs"]) {
    await check(name, () => run(name, reads[name]));
  }
  await check("get_project and get_identity", async () => {
    const { projects } = await run("truss_list_projects");
    if (projects[0]) await run("truss_get_project", { id: projects[0].id });
    const { identities } = await run("truss_list_identities", { page_size: 1 });
    assert.ok(identities.length <= 1);
    if (identities[0]) await run("truss_get_identity", { id: identities[0].id });
  });
  await check("OAuth2 client create and delete", async () => {
    const c = await run("truss_create_oauth2_client", { name: T, redirectUris: ["https://example.com/cb"] });
    await raw("truss_delete_oauth2_client", { id: c.client_id });
    assert.ok(!JSON.stringify(await run("truss_list_oauth2_clients")).includes(c.client_id));
  });
} finally {
  await raw("truss_execute_sql", { dry_run: false, statements: [{ sql: `drop table if exists ${T}` }] });
  await client.close();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
