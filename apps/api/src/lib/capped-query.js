import pg from "pg";
import { stripLeadingComments } from "./readonly-sql.js";

// Postgres itself stops sending rows at the cap, so the SQL is never rewritten. A write always
// finishes first: the cap only limits how many of its RETURNING rows are sent back.
class CappedQuery extends pg.Query {
  #synced = false;

  // The server waits for exactly one sync: without it the connection hangs, a second one confuses the next query.
  #sync(connection) {
    if (!this.#synced) connection.sync();
    this.#synced = true;
  }

  handlePortalSuspended(connection) {
    this.#sync(connection);
  }

  handleCommandComplete(msg, connection) {
    super.handleCommandComplete(msg, { sync: () => this.#sync(connection) });
  }

  handleEmptyQuery(connection) {
    this.#sync(connection);
  }

  handleError(err, connection) {
    this.#sync(connection);
    super.handleError(err, connection);
  }
}

/** Runs one statement and returns at most rowLimit rows. `truncated` is true only when rows were left out. */
export async function runCapped(client, { text, values = [], rowLimit, timeoutMs }) {
  const result = await new Promise((resolve, reject) => {
    const query = new CappedQuery({ text, values, rows: rowLimit + 1 }, null, (err, res) => (err ? reject(err) : resolve(res)));
    query.query_timeout = timeoutMs;
    client.query(query);
  });
  const truncated = result.rows.length > rowLimit;
  const rows = truncated ? result.rows.slice(0, rowLimit) : result.rows;
  return {
    rows,
    fields: result.fields || [],
    // After a cut-off, Postgres does not say which command ran or how many rows it touched.
    rowCount: truncated ? rows.length : result.rowCount,
    command: result.command || stripLeadingComments(text).match(/^\w+/)?.[0].toUpperCase() || null,
    truncated,
  };
}

const SESSION_STATEMENT = /^(set|reset|discard|listen|unlisten|deallocate)\b/i;

/** SET, LISTEN and the like would change the shared connection for whoever uses it next. */
export function changesSession(sql) {
  return SESSION_STATEMENT.test(stripLeadingComments(sql));
}
