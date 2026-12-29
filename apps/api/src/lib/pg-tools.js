import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { getActiveDatabaseUrl } from "./state.js";

// Alpine installs each client version side by side here.
const CLIENT_DIR = "/usr/libexec/postgresql";
const NEWEST_CLIENT = 18;

/** Oldest installed client that can still talk to this server. A newer one may write SQL the server rejects. */
export function pgToolPath(name, serverMajor, exists = existsSync) {
  for (let v = Math.max(serverMajor, 16); v <= NEWEST_CLIENT; v++) {
    const file = `${CLIENT_DIR}${v}/${name}`;
    if (exists(file)) return file;
  }
  return name;
}

/** Runs pg_dump or psql against dbName. Resolves on exit code 0, otherwise rejects with the tool's error. What it prints goes to `output`. */
export async function runPgTool(name, pool, dbName, args, output = null) {
  const { rows } = await pool.query("select current_setting('server_version_num')::int / 10000 as major");
  const url = new URL(getActiveDatabaseUrl());
  const connection = ["-h", url.hostname, "-p", url.port || "5432", "-U", decodeURIComponent(url.username), "-d", dbName];
  // The password goes through the environment, never the command line.
  const env = { ...process.env, PGPASSWORD: decodeURIComponent(url.password) };
  return new Promise((resolve, reject) => {
    const child = spawn(pgToolPath(name, rows[0].major), [...connection, ...args], { env, stdio: ["ignore", output ? "pipe" : "ignore", "pipe"] });
    if (output) {
      child.stdout.pipe(output, { end: false });
      output.once("close", () => child.kill());
    }
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `${name} exited with code ${code}`))));
  });
}
