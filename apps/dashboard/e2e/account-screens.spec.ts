import { test, expect as check, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

// Needs a stack with sign-in on, and an administrator's email and password.
const ADMIN = { email: process.env.E2E_ADMIN_EMAIL || "", password: process.env.E2E_ADMIN_PASSWORD || "" };
const stamp = Date.now().toString(36);
const PERSON = { email: `person-${stamp}@example.com`, password: `First-pw-${stamp}` };
const NEW_PASSWORD = `Second-pw-${stamp}`;

const expect = check.configure({ timeout: 20_000 });

test.skip(!ADMIN.email, "E2E_ADMIN_EMAIL is not set");
test.describe.configure({ mode: "serial" });

let page: Page;
const failed: string[] = [];

function watch(p: Page) {
  p.on("response", (r) => {
    const what = `${r.request().method()} ${new URL(r.url()).pathname} ${r.status()}`;
    // Asking who is signed in answers 401 when nobody is.
    if (r.status() >= 400 && /\/api\//.test(r.url()) && what !== "GET /api/auth/session 401") failed.push(what);
  });
  p.on("pageerror", (e) => failed.push(`page error: ${e.message}`));
  p.on("dialog", (d) => d.accept());
}

async function signIn(p: Page, { email, password }: { email: string; password: string }) {
  await p.goto("/login");
  await p.locator('input[type="email"]').fill(email);
  await p.locator('input[type="password"]').fill(password);
  await p.locator('form button[type="submit"]').click();
}

async function newPage(browser: Browser) {
  const p = await (await browser.newContext({ acceptDownloads: true })).newPage();
  p.setDefaultTimeout(20_000);
  watch(p);
  return p;
}

const nav = (p: Page, name: string) => p.locator("button.truss-nav-btn").filter({ hasText: new RegExp(`^${name}\\d*\\+?$`) }).last().click();
async function open(p: Page, area: string, screen: string) {
  await p.locator("button").filter({ hasText: new RegExp(`^${area}$`) }).first().click();
  await nav(p, screen);
}
const row = (p: Page, email: string) => p.locator("div.rounded-lg").filter({ hasText: email }).filter({ has: p.locator('input[type="checkbox"]') }).last();
async function download(p: Page, click: () => Promise<void>) {
  const [file] = await Promise.all([p.waitForEvent("download"), click()]);
  return readFileSync(await file.path());
}

test.beforeAll(async ({ browser }) => {
  page = await newPage(browser);
  await signIn(page, ADMIN);
  await expect(page.locator("button.truss-nav-btn").first()).toBeVisible();
});
test.beforeEach(() => { failed.length = 0; });
test.afterEach(() => { expect(failed).toEqual([]); });
test.afterAll(async () => { await page?.context().close(); });

test("overview shows real sign-in numbers and settings", async () => {
  await open(page, "Authentication", "Overview");
  await expect(page.getByText("Sign-in service connected")).toBeVisible();
  await expect(page.getByText("What Ory Kratos allows")).toBeVisible();
  await expect(page.getByText(ADMIN.email).first()).toBeVisible();
});

test("users: create, search, ban, unban, metadata, administrator", async () => {
  await open(page, "Authentication", "Users");
  await page.getByPlaceholder("user@email.com").fill(PERSON.email);
  await page.getByPlaceholder("password (min 8 chars)").fill(PERSON.password);
  await page.getByRole("button", { name: "Create User" }).click();
  await expect(page.getByText(/User created/)).toBeVisible();

  const search = page.getByPlaceholder("Search by email and press Enter...");
  await search.fill(PERSON.email);
  await search.press("Enter");
  await expect(row(page, PERSON.email)).toBeVisible();
  await expect(page.locator('input[type="checkbox"]')).toHaveCount(2);

  await row(page, PERSON.email).getByRole("button", { name: "Ban", exact: true }).click();
  await row(page, PERSON.email).getByRole("button", { name: "Unban" }).click();
  await expect(row(page, PERSON.email).getByRole("button", { name: "Ban", exact: true })).toBeVisible();

  await row(page, PERSON.email).getByText(PERSON.email).click();
  await page.getByRole("button", { name: "Make Administrator" }).click();
  await expect(page.getByText("This user is now an administrator.")).toBeVisible();
  await page.getByRole("button", { name: "Remove Administrator" }).click();
  await expect(page.getByText("This user is no longer an administrator.")).toBeVisible();

  await page.getByRole("button", { name: "Save Metadata" }).click();
  await expect(page.getByText("Metadata saved.")).toBeVisible();
});

test("a recovery link sets a new password", async ({ browser }) => {
  await page.getByRole("button", { name: /Recovery Link/ }).click();
  const text = await page.getByText(/valid for one hour/).innerText();
  const [, link, code] = text.match(/Link: (\S+) Code: (\S+)/)!;
  const person = await newPage(browser);
  await person.goto(new URL(link).pathname + new URL(link).search);
  await person.getByLabel("Code").fill(code);
  await person.getByLabel("New password").fill(NEW_PASSWORD);
  await person.getByRole("button", { name: "Set new password" }).click();
  await expect(person.getByText(/Your password is changed/)).toBeVisible();
  await person.context().close();
});

test("someone who is not an administrator sees why, without failed requests", async ({ browser }) => {
  const person = await newPage(browser);
  await signIn(person, { email: PERSON.email, password: NEW_PASSWORD });
  await expect(person.locator("button.truss-nav-btn").first()).toBeVisible();
  await person.waitForLoadState("networkidle");
  failed.length = 0; // The home screen asks for the server database, which only administrators may use.
  for (const screen of ["Overview", "Users", "Providers", "Sessions", "Developer"]) {
    await open(person, "Authentication", screen);
    await expect(person.getByText(/Only administrators of this server can see/)).toBeVisible();
  }
  await open(person, "Settings", "General");
  await expect(person.getByText(/Only administrators of this server can see/)).toBeVisible();
  await nav(person, "Data Export");
  await expect(person.getByRole("button", { name: "Export Configuration" })).toBeVisible();
  await expect(person.getByRole("button", { name: "Export Users" })).toHaveCount(0);

  await nav(person, "Account");
  await person.getByTitle("Edit display name").click();
  await person.getByLabel("Display name").fill("Renamed Person");
  await person.getByLabel("Display name").press("Enter");
  await expect(person.getByText("Display name saved.")).toBeVisible();
  expect(failed).toEqual([]);
  await person.reload();
  await expect(person.getByText("Renamed Person").first()).toBeVisible();
  await person.waitForLoadState("networkidle");
  failed.length = 0;
  await person.context().close();
});

test("import and export users", async () => {
  await open(page, "Authentication", "Users");
  await page.getByRole("button", { name: /Import/ }).first().click();
  const modal = page.locator("div.fixed");
  await modal.locator("textarea").fill(`email,password\nimported-${stamp}@example.com,"Import,pw-${stamp}"\nnot-an-address,x`);
  await modal.getByRole("button", { name: /^Import/ }).click();
  await expect(modal.getByText("1 imported, 1 failed")).toBeVisible();
  await modal.getByRole("button", { name: "Close" }).click();
  const csv = String(await download(page, () => page.getByRole("button", { name: /Export/ }).first().click()));
  expect(csv).toContain(`imported-${stamp}@example.com`);
  expect(csv).not.toMatch(/\$2[aby]\$|argon2/);
});

test("providers show the callback address and the Kratos settings", async () => {
  await open(page, "Authentication", "Providers");
  await page.getByRole("button", { name: /GitHub/ }).first().click();
  await expect(page.getByText(/self-service\/methods\/oidc\/callback\/github/)).toBeVisible();
  await expect(page.getByText(/client_id: YOUR_CLIENT_ID/)).toBeVisible();
});

test("sessions and login history", async () => {
  await open(page, "Authentication", "Sessions");
  await expect(page.getByText(ADMIN.email).first()).toBeVisible();
  await page.getByRole("button", { name: /Login History/ }).click();
  await expect(page.getByText(ADMIN.email).first()).toBeVisible();
});

test("developer: webhook, template and schema", async () => {
  await open(page, "Authentication", "Developer");
  await page.getByRole("button", { name: /Add Webhook/ }).click();
  await page.getByPlaceholder("My webhook").fill(`hook-${stamp}`);
  await page.getByPlaceholder("https://example.com/webhook").fill("https://example.com/hook");
  await page.getByLabel(/login/).first().check();
  await page.getByRole("button", { name: "Save Webhook" }).click();
  await expect(page.getByText(`hook-${stamp}`)).toBeVisible();
  await page.getByTitle("Delete", { exact: true }).last().click();
  await expect(page.getByText(`hook-${stamp}`)).toHaveCount(0);

  await page.locator("div.rounded").filter({ hasText: "Organization Invitation" }).last().getByRole("button").first().click();
  await page.getByRole("button", { name: "Save Template" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
});

test("audit log ranges show which one is on", async () => {
  await open(page, "Authentication", "Audit Logs");
  await page.getByRole("button", { name: "7d" }).click();
  await expect(page.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("span, p, td").filter({ hasText: /^admin\.user\.create$/ }).first()).toBeVisible();
});

test("general settings, notifications and data export", async () => {
  await open(page, "Settings", "General");
  await page.getByLabel("App Name").fill(`App ${stamp}`);
  await page.getByLabel("Environment Label").selectOption("staging");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(`App ${stamp} · Staging`)).toBeVisible();

  await nav(page, "Notifications");
  const team = page.getByRole("switch", { name: "Team activity" });
  const before = await team.getAttribute("aria-checked");
  await team.click();
  await page.getByRole("button", { name: "Save Preferences" }).click();
  await expect(page.getByText("Notification preferences saved.")).toBeVisible();
  await page.reload();
  await open(page, "Settings", "Notifications");
  expect(await team.getAttribute("aria-checked")).not.toBe(before);

  await nav(page, "Data Export");
  expect(String(await download(page, () => page.getByRole("button", { name: "Export Database" }).click()))).toContain("PostgreSQL database dump");
  expect(JSON.parse(String(await download(page, () => page.getByRole("button", { name: "Export Configuration" }).click())))).toHaveProperty("general");
  expect(String(await download(page, () => page.getByRole("button", { name: "Export Users" }).click()))).toContain(ADMIN.email);
  if (process.env.E2E_STORAGE) await download(page, () => page.getByRole("button", { name: "Export Storage" }).click());
});

test("danger zone asks first and only clears own data", async () => {
  await open(page, "Settings", "Account");
  await page.getByRole("button", { name: "Danger Zone" }).click();
  for (const [button, answer] of [
    ["Clear Saved Queries", /saved queries deleted/], ["Clear Audit Logs", /audit entries deleted/],
    ["Reset My Settings", /back to the defaults/], ["Reset Server Settings", /server settings are back/],
  ] as const) {
    await page.getByRole("button", { name: button }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText(answer)).toBeVisible();
  }
  await expect(page.getByText(`App ${stamp}`)).toHaveCount(0);
});

test("permissions: assign, look up, import and delete", async () => {
  await open(page, "Permissions", "Permissions");
  await page.getByRole("button", { name: /Assign Role/ }).click();
  const modal = page.locator("div.fixed").last();
  await modal.getByLabel("Subject").fill(PERSON.email);
  await modal.getByRole("button", { name: new RegExp(PERSON.email) }).click();
  await modal.locator("select").selectOption({ index: 1 });
  await modal.getByPlaceholder("e.g. my-project").fill(`object-${stamp}`);
  await modal.getByPlaceholder("e.g. editors").fill("editors");
  await modal.getByRole("button", { name: /Assign/ }).click();
  await expect(modal).toHaveCount(0);

  const who = page.locator("div.rounded").filter({ has: page.getByText("Who Can Access?") }).last();
  await who.locator("select").selectOption({ index: 1 });
  await who.getByPlaceholder("e.g. my-project").fill(`object-${stamp}`);
  await who.getByRole("button", { name: "Look Up" }).click();
  await expect(who.getByText("1 subject with access to")).toBeVisible();

  await page.getByTitle("Import tuples from JSON").click();
  const json = page.locator("div.fixed").last();
  await json.locator("textarea").fill(JSON.stringify([{ namespace: "no-such-namespace", object: "x", relation: "y", subject_id: "z" }]));
  await json.getByRole("button", { name: "Import" }).click();
  await expect(json.getByText(/failed 1/)).toBeVisible();
  await json.getByRole("button", { name: "Cancel" }).click();

  const entry = page.locator("tr").filter({ hasText: `object-${stamp}` });
  await entry.getByTitle("Delete tuple").click();
  await expect(entry).toHaveCount(0);
});

test("the last administrator cannot be deleted; others can", async () => {
  await open(page, "Authentication", "Users");
  for (const email of [PERSON.email, `imported-${stamp}@example.com`]) {
    const search = page.getByPlaceholder("Search by email and press Enter...");
    await search.fill(email);
    await search.press("Enter");
    await row(page, email).getByRole("button", { name: /^Delete/ }).click();
    await expect(page.getByText(`No users matching "${email}".`)).toBeVisible();
  }
  expect(failed).toEqual([]);
  await open(page, "Settings", "Account");
  await page.getByRole("button", { name: "Delete Account" }).click();
  await page.getByLabel(/Type your email/).fill(ADMIN.email);
  await page.getByRole("button", { name: "Confirm Delete" }).click();
  await expect(page.getByRole("alert")).toContainText(/administrator/);
  expect(failed.splice(0)).toEqual(["POST /api/settings/danger/delete-account 409"]);
});

test("signing out loads a fresh page", async () => {
  await page.evaluate(() => { (window as any).stillHere = true; });
  await page.getByRole("button", { name: "Sign Out" }).first().click();
  await expect(page.locator('input[type="email"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).stillHere)).toBeUndefined();
});
