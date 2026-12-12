import { expect, test } from "@playwright/test";
import type { UsageData } from "../../lib/usage-report";

test("an oversized saved report can be replaced without rendering its hourly buckets", async ({ page }) => {
  const until = Date.parse("2026-09-01T00:00:00Z") / 1000;
  const report: UsageData = {
    since: 0, until, generatedAt: until, sessions: [], events: [], intervals: [], snapshots: [],
    coverage: { files: 0, scanned: 0, skippedRecords: 0, invalidUsage: 0, missingTime: 0, duplicateEvents: 0, rewrittenSessions: 0, undatedUsage: 0 },
  };
  let scans = 0;
  await page.route("**/api/usage**", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: report });
    scans++;
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: { ...report, since: Date.parse(params.get("since")!) / 1000, until: Date.parse(params.get("until")!) / 1000 } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Usage report", exact: true }).click();
  const warning = page.getByRole("alert").filter({ hasText: "3,660 days" });
  await expect(warning).toBeVisible();
  const from = page.getByLabel("Report from", { exact: true });
  const generate = page.getByRole("button", { name: "Generate report", exact: true });
  await from.fill("1970-01-01T00:00");
  await page.getByLabel("Report to", { exact: true }).fill("2026-09-01T00:00");
  await generate.click();
  await expect(warning).toBeVisible();
  await from.fill("2025-09-01T00:00");
  await generate.click();
  await expect(page.getByTestId("usage-total")).toHaveText("0");
  await expect(warning).toBeHidden();
  expect(scans).toBe(1);
  const windows = page.getByRole("region", { name: "Usage time windows" });
  const rows = windows.locator("tbody tr");
  await expect(rows).toHaveCount(240);
  await windows.getByRole("button", { name: "Show more windows" }).click();
  await expect(rows).toHaveCount(480);
});
