// The API reference must only list Authentication, Settings and Permissions routes that exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as docs from "../../src/docs/openapi-base.js";

const dir = new URL("../../src/routes/", import.meta.url);
const shape = (path) => path.replace(/:\w+|\{\w+\}/g, "{}");
const area = /^\/api\/(auth|settings|keto)\//;

test("the API reference and the account routes match", () => {
  const spec = Object.values(docs).find((v) => v?.paths);
  const served = new Set();
  for (const file of readdirSync(dir)) {
    for (const [, method, path] of readFileSync(new URL(file, dir), "utf8").matchAll(/router\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)) {
      if (area.test(path)) served.add(`${method} ${shape(path)}`);
    }
  }
  const listed = new Set(Object.entries(spec.paths).filter(([path]) => area.test(path)).flatMap(([path, methods]) => Object.keys(methods).map((m) => `${m} ${shape(path)}`)));
  assert.deepEqual([...listed].filter((r) => !served.has(r)), [], "listed but not served");
  assert.deepEqual([...served].filter((r) => !listed.has(r)), [], "served but not listed");
});
