import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { addTarFile, endTar } from "../../src/lib/tar.js";
import { csvCell } from "../../src/lib/helpers.js";
import { renderTemplate } from "../../src/lib/mail-templates.js";

test("tar unpacks what was put in, long and non-English names included", async () => {
  const files = { "b/a.txt": "hello", "b/empty": "", [`b/${"deep/".repeat(30)}x.bin`]: "x".repeat(1025), "b/naïve 文件.txt": "ok" };
  const out = new PassThrough();
  const chunks = [];
  out.on("data", (c) => chunks.push(c));
  for (const [name, text] of Object.entries(files)) await addTarFile(out, name, Buffer.byteLength(text), [Buffer.from(text)]);
  endTar(out);
  await new Promise((r) => out.on("end", r));
  const dir = mkdtempSync(join(tmpdir(), "truss-tar-"));
  try {
    writeFileSync(join(dir, "x.tar"), Buffer.concat(chunks));
    execFileSync("tar", ["-xf", "x.tar"], { cwd: dir });
    for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(dir, name), "utf8"), text, name);
  } finally { rmSync(dir, { recursive: true }); }
});

test("a file that changed size during the export stops it", async () => {
  const out = new PassThrough().resume();
  await assert.rejects(addTarFile(out, "a", 3, [Buffer.from("four")]), /changed/);
});

test("spreadsheet formulas become text", () => {
  for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", " =1", "\t=1"]) assert.match(csvCell(bad), /^"?'/, bad);
  assert.equal(csvCell('a "b", c'), '"a ""b"", c"');
  assert.equal(csvCell("ann@x.test"), "ann@x.test");
  assert.equal(csvCell(null), "");
});

test("a template line without its values is left out, and values stay text", () => {
  const mail = renderTemplate({ subject: "Hi {{name}}", body: "Code {{code}}\n\nOpen {{link}}\n\nBye" }, { name: "a\nBcc: x", code: "<i>1</i>", link: "" });
  assert.equal(mail.subject, "Hi a Bcc: x");
  assert.equal(mail.text, "Code <i>1</i>\n\nBye");
  assert.ok(mail.html.includes("Code &#60;i&#62;1&#60;/i&#62;"));
  assert.ok(renderTemplate({ subject: "x", body: "{{link}}" }, { link: 'https://x/?a="b"&c' }).html.includes('href="https://x/?a=&#34;b&#34;&#38;c"'));
});
