// Read-only SQL execution for API keys and AI agents. Three independent guards:
//   1. shape check: a single SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN statement
//   2. extended query protocol: Postgres itself refuses more than one statement per call
//   3. READ ONLY transaction, always rolled back: Postgres refuses any write, even inside functions

const READ_ONLY_START = /^(select|with|values|table|show|explain)\b/i;
const WRAPPABLE = /^(select|with|values|table)\b/i;
const TX_CONTROL = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare|set\s+(session|transaction))\b/i;

const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/;

export function stripLeadingComments(sql) {
  return String(sql).replace(LEADING_COMMENTS, "");
}

/** Returns { text, limited } ready to run, or throws an Error with statusCode 400. */
export function prepareReadOnlySql(sql, rowLimit) {
  const body = stripLeadingComments(sql).trim().replace(/;\s*$/, "").trim();
  const reject = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (!body) reject("sql is required.");
  if (!READ_ONLY_START.test(body)) {
    reject("Only read-only queries are allowed (SELECT, WITH, VALUES, TABLE, SHOW, EXPLAIN).");
  }
  if (!WRAPPABLE.test(body)) return { text: body, limited: false };
  // The newline keeps a trailing `-- comment` from swallowing the closing bracket.
  return { text: `SELECT * FROM (\n${body}\n) AS _truss_q LIMIT ${rowLimit + 1}`, limited: true };
}

export function isTransactionControl(sql) {
  return TX_CONTROL.test(stripLeadingComments(sql));
}

export async function runReadOnlySql(pool, sql, { params = [], rowLimit = 1000, timeoutMs = 15000 } = {}) {
  const { text, limited } = prepareReadOnlySql(sql, rowLimit);
  const client = await pool.connect();
  const startedAt = Date.now();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
    const result = await client.query({ text, values: params, queryMode: "extended" });
    const all = result.rows || [];
    const rows = all.slice(0, rowLimit);
    return {
      rows,
      rowCount: rows.length,
      columns: (result.fields || []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      truncated: limited && all.length > rowLimit,
      rowLimit,
      durationMs: Date.now() - startedAt,
      readOnly: true,
    };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}
