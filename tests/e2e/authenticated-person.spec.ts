import { expect, test } from "@playwright/test";

import { authenticatedDashboardFixture as fixture } from "./authenticated-dashboard-fixture";

test("person activity keeps its accessible table and the account menu on narrow screens", async ({ page }) => {
  await page.goto(`/people/${fixture.personId}`);
  const activity = page.getByRole("table", { name: /Meetings and time together by month/ });
  await expect(activity.getByRole("row")).toHaveCount(13);
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 360, 375, 390, 414, 768, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(page.locator('summary[aria-label="Account"]')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("a long organization name leaves the mobile account menu reachable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  await page.route("**/api/organizations", route => route.fulfill({ json: {
    teamId: fixture.teamId,
    organizations: [
      { teamId: fixture.teamId, teamName: "Investment team with a long organization name" },
      { teamId: "other", teamName: "Another team" },
    ],
  } }));
  await page.goto(`/people/${fixture.personId}`);
  await expect(page.getByRole("combobox", { name: "Organization" })).toBeInViewport({ ratio: 1 });
  await expect(page.locator('summary[aria-label="Account"]')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('summary[aria-label="Account"]').click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});
