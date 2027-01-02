// Checks the sources and the built site. Run after a build: node scripts/check.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const settings = JSON.parse(readFileSync(join(root, "site.json"), "utf8"));
const version = JSON.parse(readFileSync(join(root, "../../.release-please-manifest.json"), "utf8"))["."];
const origin = new URL(settings.site_url).origin;
const errors = [];
const fail = (page, text) => errors.push(`${page}: ${text}`);
const list = (dir) => readdirSync(dir, { recursive: true }).map((name) => name.split("\\").join("/"));
const read = (...path) => readFileSync(join(...path), "utf8");
const decode = (text) => text.replace(/&quot;|&#34;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&#x2f;/g, "/").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html) => decode(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, ""));
const PLACEHOLDER = /\{\{\s*(?:[a-z]+(?:_[a-z]+)+|repo)\s*\}\}/;

// ─── Sources ───

const sources = list(join(root, "docs")).filter((name) => name.endsWith(".md"));
const nav = [...read(root, "zensical.toml").matchAll(/" = "([^"]+\.md)"/g)].map((match) => match[1]);
for (const name of [...sources.map((file) => `docs/${file}`), "zensical.toml", "llms-intro.md"]) {
  const text = read(root, name);
  text.split("\n").forEach((line, index) => {
    const at = `${name}:${index + 1}`;
    if (line.includes("\u2014")) fail(at, "em dash");
    if (/^(<{7}|={7}|>{7}|\|{7})( |$)/.test(line)) fail(at, "merge conflict marker");
    // "0.5.0 or older" is a fact about the past, so it stays as it is.
    if (/\d (or|and) older/.test(line)) return;
    if (line.includes(`v${version}`) || new RegExp(`(?<![\\d.])${version.replaceAll(".", "\\.")}(?![\\d.])`).test(line)) fail(at, "type {{ truss_version }}, not the version");
    if (line.includes(settings.contact_email)) fail(at, "type {{ contact_email }}, not the address");
    if (/x-release-please/.test(line)) fail(at, "release-please does not change the docs");
  });
  const prose = text.replace(/^([ \t]*)```[\s\S]*?^\1```/gm, "").replace(/`[^`\n]*`/g, "").replace(/^---$/gm, "");
  if (/\w -- \w/.test(prose)) fail(name, "double hyphen in the text");
}
for (const file of sources) if (nav.filter((name) => name === file).length !== 1) fail("zensical.toml", `${file} must be in nav once`);
for (const file of nav) if (!sources.includes(file)) fail("zensical.toml", `no page ${file}`);

// ─── Built site ───

const files = list(dist);
const have = new Set(files);
const urlOf = (name) => "/" + name.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "");
const pages = new Map(files.filter((name) => name.endsWith(".html")).map((name) => [urlOf(name), read(dist, name)]));
const canonicalOf = (html) => html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
const listed = new Set([...read(dist, "sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]));
const idsOf = new Map([...pages].map(([url, html]) => [url, [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => decode(match[1]))]));
const seen = new Map();

if (pages.size !== sources.length + 1) fail("dist", `${pages.size} pages from ${sources.length} sources and a 404 page`);
for (const [url, html] of pages) {
  if (PLACEHOLDER.test(visible(html))) fail(url, `unfilled ${visible(html).match(PLACEHOLDER)[0]}`);
  if (visible(html).includes("\u2014")) fail(url, "em dash");
  if (!html.includes("<!--email_off-->")) fail(url, "no email_off marker");
  for (const [, source] of html.matchAll(/<(?:script|img|video|source|iframe)\b[^>]*\ssrc="(https?:)?\/\//g)) fail(url, `loads something from another site ${source ?? ""}`);
  for (const [tag] of html.matchAll(/<link\b[^>]*rel="(?:stylesheet|preconnect|preload)"[^>]*>/g)) if (/href="https?:/.test(tag)) fail(url, `loads ${tag}`);
  for (const [, href] of html.matchAll(/<(?:a|link|img|video|script)\b[^>]*\s(?:href|src|poster)="([^"]+)"/g)) {
    const target = new URL(decode(href), origin + (url === "/404" ? "/" : url));
    if (target.origin !== origin) continue;
    const path = decodeURI(target.pathname);
    const anchor = decodeURIComponent(target.hash.slice(1));
    if (!pages.has(path) && !have.has(path.slice(1))) fail(url, `broken link ${href}`);
    else if (anchor && pages.has(path) && !idsOf.get(path).includes(anchor)) fail(url, `missing anchor ${href}`);
  }
  if (url === "/404") {
    if (!/name="robots" content="noindex/.test(html)) fail(url, "needs noindex");
    continue;
  }

  const meta = (name) => decode(html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? "");
  const title = decode(html.match(/<title>([^<]*)/)?.[1] ?? "");
  const description = meta("description");
  if (title.length < 15 || title.length > 65) fail(url, `title is ${title.length} characters`);
  if (description.length < 70 || description.length > 165) fail(url, `description is ${description.length} characters`);
  for (const text of [title, description]) {
    if (seen.has(text)) fail(url, `repeats the title or description of ${seen.get(text)}`);
    seen.set(text, url);
  }
  if (/name="robots" content="noindex/.test(html)) fail(url, "has noindex");
  if (canonicalOf(html) !== origin + url) fail(url, `canonical is ${canonicalOf(html)}`);
  if (meta("og:url") !== origin + url) fail(url, `og:url is ${meta("og:url")}`);
  if (!listed.has(origin + url)) fail(url, "missing from the sitemap");
  if (!meta("og:image") || !have.has(meta("og:image").replace(`${origin}/`, ""))) fail(url, `missing share image ${meta("og:image")}`);
  if ((html.match(/<h1[\s>]/g) ?? []).length !== 1) fail(url, "needs exactly one h1");
  const ids = idsOf.get(url);
  for (const id of new Set(ids)) if (ids.indexOf(id) !== ids.lastIndexOf(id)) fail(url, `repeated id ${id}`);
  if (!/<link rel="alternate" type="text\/markdown"/.test(html)) fail(url, "no Markdown copy");

  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  if (!blocks.length) fail(url, "no structured data");
  for (const [, json] of blocks) {
    try { JSON.parse(json); } catch { fail(url, "structured data is not JSON"); }
  }
}
for (const url of listed) if (!pages.has(new URL(url).pathname)) fail("sitemap.xml", `no page for ${url}`);
for (const name of ["robots.txt", "llms.txt", "llms-full.txt", "_headers", "_redirects", "favicon.svg", "og-docs.png"]) if (!existsSync(join(dist, name))) fail(name, "missing");
for (const name of files.filter((name) => /\.(md|txt|xml|json)$|^_/.test(name))) {
  const text = read(dist, name);
  if (PLACEHOLDER.test(text)) fail(name, `unfilled ${text.match(PLACEHOLDER)[0]}`);
}
for (const [, url] of read(dist, "llms.txt").matchAll(/\]\(([^)]+)\)/g)) if (!have.has(url.replace(settings.site_url, ""))) fail("llms.txt", `broken link ${url}`);

console.log(errors.length ? errors.join("\n") : `${pages.size} pages checked, no problems`);
process.exit(errors.length ? 1 : 0);
