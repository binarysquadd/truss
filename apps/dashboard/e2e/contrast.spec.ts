import { test, expect, type Locator } from "@playwright/test";
import { loadDashboard, navigateTo } from "./helpers";

/** WCAG contrast of an element's text against everything painted behind it. */
const contrast = (el: Locator) => el.evaluate((node) => {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const chain: Element[] = [];
  for (let e: Element | null = node; e; e = e.parentElement) chain.unshift(e);
  const paint = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
  const luminance = () => {
    const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  paint("white");
  for (const e of chain) paint(getComputedStyle(e).backgroundColor);
  const behind = luminance();
  paint(getComputedStyle(node).color);
  const text = luminance();
  return (Math.max(text, behind) + 0.05) / (Math.min(text, behind) + 0.05);
});

for (const theme of ["dark", "light"]) {
  test(`the message for a refused query is readable in the ${theme} theme`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("truss.theme", t), theme);
    const error = "permission denied for table secrets";
    await page.route("**/api/sql/query", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error }) }));
    await loadDashboard(page);
    await navigateTo(page, "Database");
    await navigateTo(page, "SQL Editor");
    await page.getByRole("button", { name: /^Run/ }).first().click();
    const message = page.getByText(error).last();
    await expect(message).toBeVisible();
    expect(await contrast(message)).toBeGreaterThanOrEqual(4.5);
  });
}
