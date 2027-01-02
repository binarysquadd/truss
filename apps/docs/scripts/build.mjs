// Fills in the {{ names }}, runs Zensical, and adds the files for machines. "dev" serves and watches instead.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(root, "..", "..");
const work = join(root, ".build");
const dist = join(root, "dist");
const read = (...path) => readFileSync(join(root, ...path), "utf8");
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], ...options }).trim();
const attempt = (action) => { try { return action(); } catch { return ""; } };
const git = (...args) => attempt(() => run("git", args));

// ─── Values for the pages ───

const settings = JSON.parse(read("site.json"));
const values = {
  ...settings,
  truss_version: JSON.parse(readFileSync(join(repoRoot, ".release-please-manifest.json"), "utf8"))["."],
  docs_commit: git("rev-parse", "--short", "HEAD") || "unknown",
};

// Only lower-case names with an underscore (and "repo") are ours, so {{ print .Subject }} in a sample stays.
function fill(text, file) {
  return text.replace(/\{\{ ([a-z]+(?:_[a-z]+)+|repo) \}\}/g, (_, name) => {
    if (!(name in values)) throw new Error(`${file}: there is no value named ${name}`);
    return values[name];
  });
}

// ─── Pages ───

const SITE = settings.site_url;
const pageId = (file) => file.replace(/\.md$/, "");
const pageUrl = (file) => (file === "index.md" ? SITE : `${SITE}${pageId(file)}/`);
const sections = [...read("zensical.toml").matchAll(/^ {2}\{ "([^"]+)" = \[\n([\s\S]*?)^ {2}\] \},$/gm)].map(([, label, items]) => ({
  label,
  items: [...items.matchAll(/\{ "([^"]+)" = "([^"]+)" \}/g)].map(([, name, file]) => ({ name, file })),
}));

// A shallow clone would give every page the date of the newest commit.
function changeDates() {
  const dates = new Map();
  if (git("rev-parse", "--is-shallow-repository") !== "false") return dates;
  let date;
  for (const line of git("log", "--format=date %cs", "--name-only", "--relative", "--", "docs").split("\n")) {
    if (line.startsWith("date ")) date = line.slice(5);
    else if (line && !dates.has(line)) dates.set(line, date);
  }
  return dates;
}

function loadPage(file, dates) {
  const [, head, body] = fill(read("docs", file), file).match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  if (!head) throw new Error(`${file}: no front matter`);
  const field = (name) => head.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1].trim().replace(/^"(.*)"$/, "$1") ?? "";
  return { file, head, body, title: field("title"), description: field("description"), updated: dates.get(`docs/${file}`) };
}

function structuredData(page) {
  const url = pageUrl(page.file);
  const organization = { "@type": "Organization", "@id": `${settings.product_url}#organization`, name: "Truss", url: settings.product_url, sameAs: [`https://github.com/${settings.repo}`] };
  const by = { "@id": organization["@id"] };
  const crumbs = [{ name: "Truss Docs", item: SITE }, ...(url === SITE ? [] : [{ name: page.title, item: url }])];
  const graph = [
    organization,
    { "@type": "WebSite", "@id": `${SITE}#website`, name: "Truss Docs", url: SITE, publisher: by },
    {
      "@type": "TechArticle",
      "@id": `${url}#article`,
      headline: page.title,
      description: page.description,
      url,
      image: `${SITE}og-docs.png`,
      inLanguage: "en",
      articleSection: sections.find(({ items }) => items.some((item) => item.file === page.file))?.label,
      dateModified: page.updated,
      isPartOf: { "@id": `${SITE}#website` },
      author: by,
      publisher: by,
    },
    { "@type": "BreadcrumbList", itemListElement: crumbs.map((crumb, index) => ({ "@type": "ListItem", position: index + 1, ...crumb })) },
  ];
  return JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c");
}

function writePage(page) {
  const extra = [`markdown: "/${page.file}"`, `jsonld: ${JSON.stringify(structuredData(page))}`];
  if (page.updated) extra.push(`updated: "${page.updated}"`);
  const target = join(work, "docs", page.file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `---\n${page.head}\n${extra.join("\n")}\n---\n${page.body}`);
}

const pageFiles = () => readdirSync(join(root, "docs"), { recursive: true }).map((name) => name.split("\\").join("/")).filter((name) => name.endsWith(".md")).sort();

function prepare() {
  mkdirSync(work, { recursive: true });
  for (const name of ["docs", "overrides"]) rmSync(join(work, name), { recursive: true, force: true });
  cpSync(join(root, "overrides"), join(work, "overrides"), { recursive: true });
  cpSync(join(root, "docs"), join(work, "docs"), { recursive: true, filter: (path) => !path.endsWith(".md") });
  cpSync(join(root, "public"), join(work, "docs"), { recursive: true });
  for (const name of ["robots.txt"]) writeFileSync(join(work, "docs", name), fill(read("public", name), name));
  writeFileSync(join(work, "zensical.toml"), fill(read("zensical.toml"), "zensical.toml"));
  const dates = changeDates();
  const pages = pageFiles().map((file) => loadPage(file, dates));
  pages.forEach(writePage);
  return pages;
}

// ─── Plain Markdown copies, llms.txt ───

// Tabs and notes become bold headings. Code is kept byte for byte.
function plain(lines) {
  const out = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mark = line.match(/^\s*(`{3,})/)?.[1];
    if (mark) fence = fence ? (mark.length >= fence.length ? "" : fence) : mark;
    const block = !fence && !mark && line.match(/^(?:=== "(.+)"|(?:!!!|\?\?\?\+?) (\w+)(?: "(.+)")?)$/);
    if (!block) { out.push(line); continue; }
    const inner = [];
    while (i + 1 < lines.length && (/^ {4}/.test(lines[i + 1]) || !lines[i + 1].trim())) inner.push(lines[++i].slice(4));
    const kind = block[2] && block[2][0].toUpperCase() + block[2].slice(1);
    out.push(`**${block[1] ?? (block[3] ? `${kind}: ${block[3]}` : kind)}**`, ...plain(inner));
  }
  return out;
}

function toMarkdown(page) {
  const text = plain(page.body.split("\n")).join("\n").split(/^([ \t]*```[\s\S]*?^[ \t]*```[ \t]*$)/m).map((part, index) => (index % 2 ? part : part
    .replace(/<figure[\s\S]*?<\/figure>/g, "")
    .replace(/<\/?(?:div|span)\b[^>]*>/g, "")
    .replace(/ ?\{ ?[.#:][^}\n]*\}/g, "")
    .replace(/:(?:lucide|material|octicons|fontawesome|simple)-[\w-]+:\s*/g, "")
    .replace(/\]\((?!#|[a-z]+:)([^)#]+)(#[^)]*)?\)/g, (_, link, anchor = "") => {
      const path = posix.join(posix.dirname(page.file), link);
      return `](${path.endsWith(".md") ? pageUrl(path) : SITE + path}${anchor})`;
    })
    .replace(/\]\((#[^)]*)\)/g, `](${pageUrl(page.file)}$1)`))).join("").replace(/\n{3,}/g, "\n\n").trim();
  return `# ${page.title}\n\n> ${page.description}\n\nSource: ${pageUrl(page.file)}\n\n${text}\n`;
}

function addMachineFiles(site, pages) {
  const byFile = new Map(pages.map((page) => [page.file, page]));
  for (const page of pages) writeFileSync(join(site, page.file), toMarkdown(page));
  writeFileSync(join(site, "llms-full.txt"), pages.map(toMarkdown).join("\n---\n\n"));
  const lists = sections.map(({ label, items }) => `## ${label}\n\n${items.map(({ name, file }) => {
    if (!byFile.has(file)) throw new Error(`zensical.toml: no page ${file}`);
    return `- [${name}](${SITE}${file}): ${byFile.get(file).description}`;
  }).join("\n")}\n`);
  writeFileSync(join(site, "llms.txt"), [fill(read("llms-intro.md"), "llms-intro.md"), ...lists].join("\n"));
}

// Without these markers Cloudflare swaps example addresses in code samples for broken links.
function keepEmails(site) {
  for (const name of readdirSync(site, { recursive: true }).filter((name) => name.endsWith(".html"))) {
    const html = readFileSync(join(site, name), "utf8");
    writeFileSync(join(site, name), html.replace(/<body[^>]*>/, "$&<!--email_off-->").replace(/<\/body>/, "<!--/email_off--></body>"));
  }
}

// ─── Zensical ───

// Installs the pinned Zensical into .venv, with uv if it is there, else with Python 3.12 or newer.
function zensical() {
  const venv = join(root, ".venv");
  const bin = join(venv, process.platform === "win32" ? "Scripts" : "bin");
  const stamp = join(venv, "requirements.hash");
  const wanted = createHash("sha256").update(read("requirements.txt")).digest("hex");
  if (attempt(() => readFileSync(stamp, "utf8")) !== wanted) {
    const show = { stdio: "inherit" };
    const loud = (command, args) => execFileSync(command, args, { cwd: root, ...show });
    rmSync(venv, { recursive: true, force: true });
    const uv = ["uv", join(homedir(), ".local/bin/uv")].find((name) => attempt(() => run(name, ["--version"])));
    const python = ["python3", "python", "python3.14", "python3.13", "python3.12"].find((name) =>
      attempt(() => run(name, ["-c", "import sys; print('ok' if sys.version_info >= (3, 12) else '')"])));
    if (uv) {
      loud(uv, ["venv", "--quiet", "--python", ">=3.12", venv]);
      loud(uv, ["pip", "install", "--quiet", "--python", venv, "-r", "requirements.txt"]);
    } else if (python) {
      loud(python, ["-m", "venv", venv]);
      loud(join(bin, "python"), ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "-r", "requirements.txt"]);
    } else {
      throw new Error("The docs need uv (https://docs.astral.sh/uv/) or Python 3.12 or newer.");
    }
    writeFileSync(stamp, wanted);
  }
  return join(bin, "zensical");
}

function build() {
  const pages = prepare();
  const site = join(work, "dist");
  rmSync(site, { recursive: true, force: true });
  execFileSync(zensical(), ["build", "--clean", "--strict", "-f", "zensical.toml"], { cwd: work, stdio: "inherit" });
  addMachineFiles(site, pages);
  keepEmails(site);
  rmSync(dist, { recursive: true, force: true });
  renameSync(site, dist);
  console.log(`${pages.length} pages in dist/, for Truss ${values.truss_version}`);
}

function dev() {
  prepare();
  const port = process.env.PORT || "5175";
  const host = process.env.HOST || "localhost";
  const server = spawn(zensical(), ["serve", "-f", "zensical.toml", "-a", `${host}:${port}`], { cwd: work, stdio: "inherit" });
  server.on("exit", (code) => process.exit(code ?? 0));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.kill(signal));
  const dates = changeDates();
  watch(join(root, "docs"), { recursive: true }, (_, name) => {
    const file = name?.split("\\").join("/");
    if (!file || !existsSync(join(root, "docs", file))) return;
    try {
      if (file.endsWith(".md")) writePage(loadPage(file, dates));
      else cpSync(join(root, "docs", file), join(work, "docs", file), { recursive: true });
    } catch (error) {
      console.error(error.message);
    }
  });
}

try {
  if (process.argv[2] === "dev") dev();
  else build();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
