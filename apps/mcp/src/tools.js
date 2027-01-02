/**
 * Tool catalog. Each entry is data: name, toolset, access level, description, input and run().
 * routes: the API routes it calls, so an agent with limited permissions is only offered tools that work.
 * access: "read" (no side effects), "write" (adds or changes), "destructive" (removes or overwrites).
 */
import { z } from "zod";

const seg = encodeURIComponent;
const table = z.string().describe("Table name in the public schema");
const id = z.string().min(1);
const queue = z.string().describe("Queue name");
const filters = z.record(z.string(), z.string()).describe("PostgREST-style filters, e.g. { \"status\": \"eq.active\", \"age\": \"gte.18\" }. Operators: eq, neq, gt, gte, lt, lte, like, ilike, is, in.(a,b)");
const limit = z.number().int().positive().max(200).optional();

const FILTER_RE = /^((eq|neq|gt|gte|lt|lte|like|ilike)\..*|is\.(null|true|false)|in\.\(.+\))$/s;
const checkFilters = (value = {}) => {
  for (const [column, filter] of Object.entries(value)) {
    if (!FILTER_RE.test(filter)) throw new Error(`Invalid filter on "${column}": use operator.value, e.g. "eq.${filter}".`);
  }
};
const needFilters = (value, verb) => {
  if (!value || Object.keys(value).length === 0) throw new Error(`Refusing to ${verb} without filters (it would affect every row).`);
  checkFilters(value);
};
const sameColumns = (rows) => {
  const key = (row) => Object.keys(row).sort().join("\0");
  if (rows.some((row) => key(row) !== key(rows[0]))) throw new Error("Every row must have the same columns. Use null for missing values.");
};

export const TOOLSETS = {
  database: "Schema, read-only SQL and table rows",
  diagnostics: "Slow queries, locks, connections, table health and advisors",
  queues: "Queues and their messages",
  auth: "Users, API keys and OAuth2 clients",
  platform: "Projects, storage, webhooks, realtime, gateway, branches, backups, usage and audit logs",
};

export const TOOLS = [
  // ── database ──
  { name: "truss_database_schema", set: "database", access: "read", routes: ["GET /v1/database/schema"],
    description: "List tables with columns, keys, foreign keys, indexes, sizes and estimated row counts. Start here, and pass a schema name on large databases.",
    input: { schema: z.string().optional().describe("Only this schema, e.g. public") },
    run: (api, a) => api("GET", "/v1/database/schema", { query: { schema: a.schema } }) },
  { name: "truss_describe_table", set: "database", access: "read", routes: ["GET /v1/database/tables/:schema/:table"],
    description: "Describe one table: columns, keys, indexes, triggers and row-level security policies.",
    input: { schema: z.string().default("public"), table: z.string() },
    run: (api, a) => api("GET", `/v1/database/tables/${seg(a.schema)}/${seg(a.table)}`) },
  { name: "truss_run_sql", set: "database", access: "read", routes: ["POST /v1/sql"],
    description: "Run one read-only SQL statement (SELECT, WITH, VALUES, TABLE, SHOW, EXPLAIN). It runs in a READ ONLY transaction, so Postgres itself rejects writes. Use $1, $2 with params for values.",
    input: {
      sql: z.string().min(1),
      params: z.array(z.any()).optional().describe("Values for $1, $2, ..."),
      row_limit: z.number().int().positive().max(5000).default(200),
    },
    run: (api, a) => api("POST", "/v1/sql", { body: { sql: a.sql, params: a.params, row_limit: a.row_limit, read_only: true } }) },
  { name: "truss_explain_query", set: "database", access: "read", routes: ["POST /v1/sql/explain"],
    description: "Show the query plan for a SELECT. With analyze=true the query really runs (read-only, 30s limit) and the plan has actual timings and row counts.",
    input: { sql: z.string().min(1), analyze: z.boolean().default(false) },
    run: (api, a) => api("POST", "/v1/sql/explain", { body: a }) },
  { name: "truss_query_table", set: "database", access: "read", routes: ["GET /v1/db/:table"],
    description: "Read rows from a table with filters, ordering and paging, without writing SQL.",
    input: {
      table, select: z.string().optional().describe("Comma-separated columns"), filters: filters.optional(),
      order: z.string().optional().describe("e.g. created_at.desc"),
      limit: z.number().int().positive().max(5000).default(100), offset: z.number().int().min(0).optional(),
    },
    run: (api, a) => { checkFilters(a.filters); return api("GET", `/v1/db/${seg(a.table)}`, { query: { ...a.filters, select: a.select, order: a.order, limit: a.limit, offset: a.offset } }); } },
  { name: "truss_insert_rows", set: "database", access: "write", routes: ["POST /v1/db/:table"],
    description: "Insert one or more rows into a table.",
    input: { table, rows: z.array(z.record(z.string(), z.any())).min(1).max(1000) },
    run: (api, a) => { sameColumns(a.rows); return api("POST", `/v1/db/${seg(a.table)}`, { body: a.rows }); } },
  { name: "truss_update_rows", set: "database", access: "destructive", routes: ["PATCH /v1/db/:table"],
    description: "Update rows that match the filters. Filters are required. Check the match first with truss_query_table.",
    input: { table, filters, changes: z.record(z.string(), z.any()) },
    run: (api, a) => { needFilters(a.filters, "update"); return api("PATCH", `/v1/db/${seg(a.table)}`, { query: a.filters, body: a.changes }); } },
  { name: "truss_delete_rows", set: "database", access: "destructive", routes: ["DELETE /v1/db/:table"],
    description: "Delete rows that match the filters. Filters are required. Check the match first with truss_query_table.",
    input: { table, filters },
    run: (api, a) => { needFilters(a.filters, "delete"); return api("DELETE", `/v1/db/${seg(a.table)}`, { query: a.filters }); } },
  { name: "truss_execute_sql", set: "database", access: "destructive", routes: ["POST /v1/sql/transaction"],
    description: "Run up to 20 SQL statements, including DDL, in one transaction. dry_run defaults to true: everything runs, the effect is reported, then it is rolled back. A dry run still takes the same locks while it runs. Show the user the dry-run result and get their approval before calling with dry_run=false.",
    input: {
      statements: z.array(z.object({ sql: z.string().min(1), params: z.array(z.any()).optional() })).min(1).max(20),
      dry_run: z.boolean().default(true),
    },
    run: (api, a) => api("POST", "/v1/sql/transaction", { body: a }) },
  { name: "truss_call_function", set: "database", access: "destructive", routes: ["POST /v1/db/rpc/:function"],
    description: "Call a Postgres function with named arguments. The function may change data.",
    input: { function: z.string(), args: z.record(z.string(), z.any()).default({}) },
    run: (api, a) => api("POST", `/v1/db/rpc/${seg(a.function)}`, { body: a.args }) },

  // ── diagnostics ──
  { name: "truss_slow_queries", set: "diagnostics", access: "read", routes: ["GET /v1/diagnostics/slow-queries"],
    description: "The 50 queries that used the most total time: calls, mean and max ms, rows per call and cache hit rate. Needs pg_stat_statements; if it is off, the reply says how to enable it.",
    input: {}, run: (api) => api("GET", "/v1/diagnostics/slow-queries") },
  { name: "truss_locks", set: "diagnostics", access: "read", routes: ["GET /v1/diagnostics/locks"],
    description: "Who is blocking whom, transactions open for more than 30 seconds, and a lock summary.",
    input: {}, run: (api) => api("GET", "/v1/diagnostics/locks") },
  { name: "truss_connections", set: "diagnostics", access: "read", routes: ["GET /v1/diagnostics/connections"],
    description: "Connection counts by state against the maximum, server version, uptime, database size and installed extensions.",
    input: {}, run: (api) => api("GET", "/v1/diagnostics/connections") },
  { name: "truss_table_health", set: "diagnostics", access: "read", routes: ["GET /v1/diagnostics/tables"],
    description: "Per table: live and dead rows, size, last vacuum and analyze, plus autovacuum settings.",
    input: {}, run: (api) => api("GET", "/v1/diagnostics/tables") },
  { name: "truss_performance_advisor", set: "diagnostics", access: "read", routes: ["GET /v1/advisors/performance"],
    description: "Indexes that were never used and the tables with the most dead rows.",
    input: {}, run: (api) => api("GET", "/v1/advisors/performance") },
  { name: "truss_security_advisor", set: "diagnostics", access: "read", routes: ["GET /v1/advisors/rls", "GET /v1/advisors/security"],
    description: "Tables that public API keys can reach without row-level security, plus all tables with it switched off.",
    input: {},
    run: async (api) => {
      const [exposed, overview] = await Promise.all([api("GET", "/v1/advisors/rls"), api("GET", "/v1/advisors/security")]);
      return { exposed_tables: exposed, overview };
    } },

  // ── queues ──
  { name: "truss_list_queues", set: "queues", access: "read", routes: ["GET /v1/queues"],
    description: "List queues with waiting, scheduled, in-progress and dead counts, the age of the oldest waiting message, settings, and delivery to a URL if there is one.",
    input: {}, run: (api) => api("GET", "/v1/queues") },
  { name: "truss_get_queue", set: "queues", access: "read", routes: ["GET /v1/queues/:queue"],
    description: "One queue: counts, settings and the state of its URL.",
    input: { queue }, run: (api, a) => api("GET", `/v1/queues/${seg(a.queue)}`) },
  { name: "truss_list_queue_messages", set: "queues", access: "read", routes: ["GET /v1/queues/:queue/messages"],
    description: "List messages in one state, newest first, with the start of each body. Dead messages also say why they failed. Looking does not take a message from its worker.",
    input: { queue, state: z.enum(["waiting", "scheduled", "in_progress", "done", "dead"]).default("dead"), limit: z.number().int().positive().max(100).default(20), ordering_key: z.string().optional(), cursor: z.string().optional().describe("next_cursor from the last answer") },
    run: (api, { queue: name, ...query }) => api("GET", `/v1/queues/${seg(name)}/messages`, { query }) },
  { name: "truss_get_queue_message", set: "queues", access: "read", routes: ["GET /v1/queues/:queue/messages/:id"],
    description: "One message with its full body and the result of every attempt.",
    input: { queue, id }, run: (api, a) => api("GET", `/v1/queues/${seg(a.queue)}/messages/${seg(a.id)}`) },
  { name: "truss_create_queue", set: "queues", access: "write", routes: ["POST /v1/queues"],
    description: "Create a queue. An ordered queue handles messages with the same ordering_key one at a time, in order. The type cannot be changed later.",
    input: {
      name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/), type: z.enum(["standard", "ordered"]).default("standard"), description: z.string().max(500).optional(),
      max_attempts: z.number().int().min(1).max(100).optional(), lease_seconds: z.number().int().min(10).max(3600).optional(),
    },
    run: (api, a) => api("POST", "/v1/queues", { body: a }) },
  { name: "truss_send_queue_messages", set: "queues", access: "write", routes: ["POST /v1/queues/:queue/messages"],
    description: "Send up to 100 messages. A worker or URL acts on them, so this can have real effects such as sending an email.",
    input: {
      queue,
      messages: z.array(z.object({ body: z.any(), idempotency_key: z.string().max(200).optional(), ordering_key: z.string().max(200).optional(), delay_seconds: z.number().int().min(0).max(1_209_600).optional() })).min(1).max(100),
    },
    run: (api, a) => api("POST", `/v1/queues/${seg(a.queue)}/messages`, { body: { messages: a.messages } }) },
  { name: "truss_retry_dead_messages", set: "queues", access: "destructive", routes: ["POST /v1/queues/:queue/redrive"],
    description: "Send dead messages again, all of them or only some ids, each with a full set of attempts. dry_run defaults to true and only counts them. Fix the cause first, and get the user's approval before dry_run=false: every message runs its work again.",
    input: { queue, ids: z.array(id).min(1).max(1000).optional(), dry_run: z.boolean().default(true), limit: z.number().int().min(1).max(1000).default(1000) },
    run: (api, { queue: name, ...body }) => api("POST", `/v1/queues/${seg(name)}/redrive`, { body }) },
  { name: "truss_pause_queue", set: "queues", access: "write", routes: ["PATCH /v1/queues/:queue"],
    description: "Pause or resume delivery. While paused, apps can still send messages and they wait.",
    input: { queue, paused: z.boolean() }, run: (api, a) => api("PATCH", `/v1/queues/${seg(a.queue)}`, { body: { delivery_paused: a.paused } }) },

  // ── auth ──
  { name: "truss_list_identities", set: "auth", access: "read", routes: ["GET /v1/auth/identities"],
    description: "List users. Contains personal data such as email addresses.",
    input: { page_size: z.number().int().positive().max(250).default(50), page_token: z.string().optional() },
    run: (api, a) => api("GET", "/v1/auth/identities", { query: a }) },
  { name: "truss_get_identity", set: "auth", access: "read", routes: ["GET /v1/auth/identities/:id"],
    description: "Get one user by id.", input: { id }, run: (api, a) => api("GET", `/v1/auth/identities/${seg(a.id)}`) },
  { name: "truss_list_api_keys", set: "auth", access: "read", routes: ["GET /v1/keys"],
    description: "List API keys: prefix, type, label and last use. Secrets are never returned.",
    input: {}, run: (api) => api("GET", "/v1/keys") },
  { name: "truss_create_api_key", set: "auth", access: "write", routes: ["POST /v1/keys"],
    description: "Create an API key. The full secret is returned once and will be visible in this conversation.",
    input: { label: z.string().optional(), keyType: z.enum(["anon", "service_role"]).default("anon"), projectId: z.string().optional() },
    run: (api, a) => api("POST", "/v1/keys", { body: { label: a.label, key_type: a.keyType, project_id: a.projectId } }) },
  { name: "truss_rotate_api_key", set: "auth", access: "destructive", routes: ["POST /v1/keys/:id/rotate"],
    description: "Replace an API key. The old key stops working at once; the new secret is returned once.",
    input: { id }, run: (api, a) => api("POST", `/v1/keys/${seg(a.id)}/rotate`) },
  { name: "truss_revoke_api_key", set: "auth", access: "destructive", routes: ["DELETE /v1/keys/:id"],
    description: "Revoke an API key. Anything using it stops working at once.",
    input: { id }, run: (api, a) => api("DELETE", `/v1/keys/${seg(a.id)}`) },
  { name: "truss_list_oauth2_clients", set: "auth", access: "read", routes: ["GET /v1/oauth2/clients"],
    description: "List registered OAuth2 / OIDC clients.", input: {}, run: (api) => api("GET", "/v1/oauth2/clients") },
  { name: "truss_oauth2_discovery", set: "auth", access: "read", routes: ["GET /v1/oauth2/discovery"],
    description: "OpenID Connect discovery document: issuer, endpoints and supported scopes.",
    input: {}, run: (api) => api("GET", "/v1/oauth2/discovery") },
  { name: "truss_create_oauth2_client", set: "auth", access: "write", routes: ["POST /v1/oauth2/clients"],
    description: "Register an OAuth2 / OIDC client. The client secret is returned once.",
    input: { name: z.string(), redirectUris: z.array(z.string()).optional(), grantTypes: z.array(z.string()).optional(), scope: z.string().optional() },
    run: (api, a) => api("POST", "/v1/oauth2/clients", { body: { client_name: a.name, redirect_uris: a.redirectUris, grant_types: a.grantTypes, scope: a.scope } }) },
  { name: "truss_delete_oauth2_client", set: "auth", access: "destructive", routes: ["DELETE /v1/oauth2/clients/:id"],
    description: "Delete an OAuth2 client. Apps using it can no longer sign users in.",
    input: { id }, run: (api, a) => api("DELETE", `/v1/oauth2/clients/${seg(a.id)}`) },

  // ── platform ──
  { name: "truss_status", set: "platform", access: "read", routes: ["GET /v1/status"],
    description: "Instance overview: database size, table counts, resources and which services are configured.",
    input: {}, run: (api) => api("GET", "/v1/status") },
  { name: "truss_list_modules", set: "platform", access: "read", routes: ["GET /v1/modules"],
    description: "List the features available on this instance.", input: {}, run: (api) => api("GET", "/v1/modules") },
  { name: "truss_list_projects", set: "platform", access: "read", routes: ["GET /v1/projects"],
    description: "List projects.", input: {}, run: (api) => api("GET", "/v1/projects") },
  { name: "truss_get_project", set: "platform", access: "read", routes: ["GET /v1/projects/:id"],
    description: "One project with its keys, tables, storage bucket and webhooks.",
    input: { id }, run: (api, a) => api("GET", `/v1/projects/${seg(a.id)}`) },
  { name: "truss_update_project", set: "platform", access: "destructive", routes: ["PATCH /v1/projects/:id"],
    description: "Rename a project, or set it to active or paused.",
    input: { id, name: z.string().optional(), status: z.enum(["active", "paused"]).optional() },
    run: (api, a) => api("PATCH", `/v1/projects/${seg(a.id)}`, { body: { name: a.name, status: a.status } }) },
  { name: "truss_list_buckets", set: "platform", access: "read", routes: ["GET /v1/storage/buckets"],
    description: "List storage buckets with object counts and sizes.", input: {}, run: (api) => api("GET", "/v1/storage/buckets") },
  { name: "truss_list_webhooks", set: "platform", access: "read", routes: ["GET /v1/webhooks"],
    description: "List webhooks with delivery counts and average latency.", input: {}, run: (api) => api("GET", "/v1/webhooks") },
  { name: "truss_get_webhook", set: "platform", access: "read", routes: ["GET /v1/webhooks/:id"],
    description: "One webhook with its 20 most recent deliveries.", input: { id }, run: (api, a) => api("GET", `/v1/webhooks/${seg(a.id)}`) },
  { name: "truss_realtime_status", set: "platform", access: "read", routes: ["GET /v1/realtime"],
    description: "Realtime listener state, connected clients, subscriptions and recent events.", input: {}, run: (api) => api("GET", "/v1/realtime") },
  { name: "truss_gateway_rules", set: "platform", access: "read", routes: ["GET /v1/gateway/rules"],
    description: "Access rules loaded in the API gateway.", input: {}, run: (api) => api("GET", "/v1/gateway/rules") },
  { name: "truss_list_branches", set: "platform", access: "read", routes: ["GET /v1/branches"],
    description: "List database branches.", input: {}, run: (api) => api("GET", "/v1/branches") },
  { name: "truss_list_backups", set: "platform", access: "read", routes: ["GET /v1/backups"],
    description: "List the 50 most recent database backups and their status.", input: {}, run: (api) => api("GET", "/v1/backups") },
  { name: "truss_usage_metrics", set: "platform", access: "read", routes: ["GET /v1/metrics"],
    description: "API request counts and bandwidth per key and endpoint since the API last started.", input: {}, run: (api) => api("GET", "/v1/metrics") },
  { name: "truss_audit_logs", set: "platform", access: "read", routes: ["GET /v1/audit-logs"],
    description: "Search the audit log: who changed what, and when.",
    input: { action: z.string().optional().describe("e.g. create, delete, rotate"), resource_type: z.string().optional().describe("e.g. api_key"), since: z.string().optional().describe("ISO 8601 time"), limit },
    run: (api, a) => api("GET", "/v1/audit-logs", { query: a }) },
];
