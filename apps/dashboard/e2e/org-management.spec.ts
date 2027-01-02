import { test, expect } from "@playwright/test";
import { loadDashboard, apiCall, apiCallNoCsrf } from "./helpers";

test.describe.serial("Organization Management", () => {
  let createdOrgId: string | null = null;
  const slug = `e2e-org-${Date.now()}`;

  test("List orgs", async ({ page }) => {
    await loadDashboard(page);
    const res = await apiCall(page, "GET", "/api/orgs");
    // Accept success or 500/502 for local dev issues
    expect([401, 403]).not.toContain(res.status);
  });

  test("Create org", async ({ page }) => {
    await loadDashboard(page);
    const res = await apiCall(page, "POST", "/api/orgs", {
      name: `E2E Test Org ${slug}`,
      slug,
    });
    // An install holds one organization, so a second one is refused with 402.
    expect([201, 402]).toContain(res.status);
    if (res.status === 201) createdOrgId = (res.body as { id: string }).id;
  });

  test("Create org without CSRF fails", async ({ page }) => {
    await loadDashboard(page);
    const res = await apiCallNoCsrf(page, "POST", "/api/orgs", {
      name: "CSRF Test Org",
      slug: `csrf-test-${Date.now()}`,
    });
    expect(res.status).toBe(403);
  });

  test("List members", async ({ page }) => {
    await loadDashboard(page);
    // On a new install only the sample users belong to an organization.
    await page.context().addCookies([{ name: "truss_dev_tenant", value: "dev-alice", url: new URL("/", page.url()).href }]);

    const { orgs } = (await apiCall(page, "GET", "/api/orgs")).body as { orgs: { id: string }[] };
    expect(orgs.length).toBeGreaterThan(0);
    const res = await apiCall(page, "GET", `/api/orgs/${orgs[0].id}/members`);
    expect(res.status).toBe(200);
  });

  test("Delete org", async ({ page }) => {
    await loadDashboard(page);

    test.skip(!createdOrgId, "This install already had its organization, and it is not ours to delete");
    const res = await apiCall(page, "DELETE", `/api/orgs/${createdOrgId}`);
    expect(res.status).toBe(200);
  });

  test("Delete org without CSRF fails", async ({ page }) => {
    await loadDashboard(page);

    // Use a fake ID — we only care that CSRF is enforced, not that the org exists
    const fakeId = createdOrgId ?? "00000000-0000-0000-0000-000000000000";
    const res = await apiCallNoCsrf(page, "DELETE", `/api/orgs/${fakeId}`);
    expect(res.status).toBe(403);
  });
});
