import { readFile, rename, rm, writeFile } from "node:fs/promises";

// Files that flagd and Oathkeeper watch. Each one is built from Postgres and replaced in one step.
const queues = new Map();

/** Runs `work` in a transaction that only one API server can hold for this file. */
export async function withFileLock(pool, file, work) {
  const client = await pool.connect();
  let failure;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`truss_internal.file:${file}`]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch((e) => { failure = e; });
    throw err;
  } finally {
    client.release(failure);
  }
}

async function replaceFile(file, text) {
  if (await readFile(file, "utf8").catch(() => null) === text) return;
  const temp = `${file}.tmp`;
  await rm(temp, { force: true });
  // flagd and Oathkeeper run as other users and must be able to read it
  await writeFile(temp, text, { mode: 0o644 });
  await rename(temp, file);
}

/** Rebuilds `file` from `build(client)`, which returns { content, ... }. Rejects if it cannot be written. */
export function rebuildFile(pool, file, build) {
  const run = (queues.get(file) || Promise.resolve()).then(() => withFileLock(pool, file, async (client) => {
    const built = await build(client);
    await replaceFile(file, `${JSON.stringify(built.content, null, 2)}\n`);
    return built;
  }));
  queues.set(file, run.catch(() => {}));
  return run;
}
