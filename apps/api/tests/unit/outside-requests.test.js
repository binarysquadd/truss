import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the dashboard page loads nothing from another site", () => {
  assert.doesNotMatch(read("../../../dashboard/index.html"), /(src|href)="(https?:)?\/\//);
});

test("the API documentation page loads nothing from another site", () => {
  assert.doesNotMatch(read("../../src/index.js"), /@import url|url\(['"]?https?:/);
});
