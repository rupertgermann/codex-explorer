import { expect, test } from "@playwright/test";

test("reopening an inventory table overrides the last dropdown choice", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "SQLite databases", exact: true }).click();
  await page.getByRole("button", { name: /^search-fixture / }).click();
  const atlas = page.getByRole("button", { name: "atlas_records", exact: true });
  const table = page.getByRole("combobox", { name: "Choose table" });
  await atlas.click();
  await expect(page.getByRole("region", { name: "atlas_records records" })).toBeVisible();
  await table.selectOption("empty_records");
  await expect(page.getByText("This table is empty", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await atlas.click();
  await expect(table).toHaveValue("atlas_records");
  await expect(page.getByRole("region", { name: "atlas_records records" })).toBeVisible();
});
