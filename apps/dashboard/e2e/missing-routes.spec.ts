import { test, expect } from "@playwright/test";
import { loadDashboard, navigateTo } from "./helpers";

for (const [area, first] of [["Authentication", "Overview"], ["Settings", "Account"]]) {
  test(`no ${area} screen asks for something the server does not have`, async ({ page }) => {
    const missing = new Set<string>();
    // The API answers in JSON, so an HTML page means that no such route exists.
    page.on("response", (r) => { if (r.status() === 404 && r.headers()["content-type"]?.includes("html")) missing.add(new URL(r.url()).pathname); });
    await loadDashboard(page);
    await navigateTo(page, area);
    const menu = page.locator("button.truss-nav-btn").filter({ hasText: first }).locator("xpath=ancestor::div[contains(@class, 'space-y')][last()]");
    const items = await menu.locator("button.truss-nav-btn").allInnerTexts();
    expect(items.length).toBeGreaterThan(3);
    for (const item of items) {
      await menu.getByRole("button", { name: item.trim(), exact: true }).click();
      await page.waitForTimeout(700);
    }
    expect([...missing]).toEqual([]);
    await expect(page.getByText("Cannot GET")).toHaveCount(0);
  });
}

test("a saved link to a screen that is not there opens the first one", async ({ page }) => {
  await loadDashboard(page);
  const home = new URL(page.url()).pathname.replace(/\/home.*$/, "");
  for (const [path, label] of [["auth/users", "Overview"], ["settings/general", "Account"]]) {
    await page.goto(`${home}/${path}`);
    await expect(page.locator("button.truss-nav-btn.bg-slate-800").filter({ hasText: label })).toBeVisible();
  }
});
