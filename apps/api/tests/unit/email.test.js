import { test } from "node:test";
import assert from "node:assert/strict";
import { html } from "../../src/lib/email.js";

test("values are escaped, nested markup is not", () => {
  const out = html`<p>${`<a href="x">'&`}</p>${html`<b>${"<i>"}</b>`}`;
  assert.equal(String(out), "<p>&#60;a href=&#34;x&#34;&#62;&#39;&#38;</p><b>&#60;i&#62;</b>");
});
