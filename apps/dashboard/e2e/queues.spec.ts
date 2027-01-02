import { test, expect } from "@playwright/test";
import { loadDashboard, navigateTo, apiCall } from "./helpers";

const name = `e2e-${Date.now()}`;

test.describe.serial("Queues", () => {
  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    await loadDashboard(page);
    await apiCall(page, "DELETE", `/api/queues/${name}`);
    await page.close();
  });

  test("create a queue, send a message and find it", async ({ page }) => {
    await loadDashboard(page);
    await navigateTo(page, "Queues");
    await page.getByRole("button", { name: /New queue|Create your first queue/ }).first().click();
    await page.getByLabel("Name", { exact: false }).first().fill(name);
    await page.getByText("Retries, leases and limits").click();
    await page.getByLabel("Attempts").fill("1");
    await page.getByRole("button", { name: "Create queue" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await expect(page.getByText("No messages are waiting.")).toBeVisible();
    await page.getByRole("button", { name: "Send a message" }).click();
    await page.getByLabel("Body (JSON)").fill('{"order": ');
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("The body is not valid JSON.")).toBeVisible();
    await page.getByLabel("Body (JSON)").fill('{"order": 42}');
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("button", { name: /"order":42/ }).click();
    await expect(page.getByText("0 of 1")).toBeVisible();
  });

  test("a dead message shows why, and can be sent again", async ({ page }) => {
    await loadDashboard(page);
    const pulled = await apiCall(page, "POST", `/api/queues/${name}/pull`, {}) as { body: { messages: Array<{ lease_id: string }> } };
    await apiCall(page, "POST", `/api/queues/${name}/ack`, { retries: [{ lease_id: pulled.body.messages[0].lease_id, error: "the mail server said no" }] });
    await navigateTo(page, "Queues");
    await page.getByRole("button", { name, exact: true }).click();
    await page.getByRole("tab", { name: /^Dead/ }).click();
    await page.getByRole("button", { name: /Every attempt failed/ }).click();
    await expect(page.getByText("the mail server said no").first()).toBeVisible();
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(page.getByText("No dead messages.", { exact: false })).toBeVisible();
    await page.getByRole("tab", { name: /^Waiting/ }).click();
    await expect(page.getByRole("button", { name: /"order":42/ })).toBeVisible();
  });

  test("the address keeps the open queue, and deleting needs its name", async ({ page }) => {
    await loadDashboard(page);
    await navigateTo(page, "Queues");
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/queues/detail~${name}$`));
    await page.reload();
    await page.getByRole("tab", { name: "Delivery" }).click();
    await page.getByLabel("URL").fill("http://169.254.169.254/latest");
    await page.getByRole("button", { name: "Send messages to this URL" }).click();
    await expect(page.getByRole("alert")).toContainText("url:");
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Delete queue" }).click();
    const sure = page.getByRole("dialog").getByRole("button", { name: "Delete queue" });
    await expect(sure).toBeDisabled();
    await page.getByLabel(`Type ${name} to confirm`).fill(name);
    await sure.click();
    await expect(page.getByRole("heading", { name: "Queues", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  });

  test("a queue key with its permissions", async ({ page }) => {
    await loadDashboard(page);
    await navigateTo(page, "Settings");
    await navigateTo(page, "API Keys");
    await page.getByLabel("Key type").selectOption("queue");
    await page.getByLabel("Label", { exact: true }).fill(name);
    await page.getByRole("textbox", { name: "Queues" }).fill("emails");
    await page.getByRole("button", { name: "Generate" }).click();
    await expect(page.getByText(/^truss_qk_\w{20,}/)).toBeVisible();
    await expect(page.getByText("send: emails").first()).toBeVisible();
  });
});
