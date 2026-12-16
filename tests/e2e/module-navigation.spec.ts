import { expect, test } from "@playwright/test";

test("short desktop windows can show full session and Memory rows above the support links", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  const sidebar = page.getByRole("complementary");
  await sidebar.getByRole("button", { name: "Session archive" }).click();
  const session = sidebar.getByRole("button", { name: /^atlas-project User atlas-session/ });
  await session.scrollIntoViewIfNeeded();
  await expect(session).toBeInViewport({ ratio: 1 });
  await expect(sidebar.getByRole("navigation", { name: "Support Codex Explorer" })).toBeInViewport({ ratio: 1 });
  await session.click();
  await expect(page.getByText("Investigate the atlas workflow across all local Codex sources.").last()).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 640 });
  await sidebar.getByRole("button", { name: "Markdown memory" }).click();
  const file = sidebar.getByRole("button", { name: /Atlas search fixture/ });
  await file.scrollIntoViewIfNeeded();
  await expect(file).toBeInViewport({ ratio: 1 });
  await file.click();
  await expect(page.getByRole("heading", { name: "Atlas search fixture" })).toBeVisible();
});

test("keeps all five main modules above module navigation", async ({ page }) => {
  await page.setViewportSize({ width: 1115, height: 700 });
  await page.goto("/");
  const sidebar = page.getByRole("complementary");

  for (const [module, ready] of [
    ["Markdown memory", "Search all contents…"],
    ["Session archive", "Search session contents…"],
    ["SQLite databases", "Find a store…"],
  ]) {
    await sidebar.getByRole("button", { name: module, exact: true }).click();
    await expect(sidebar.getByPlaceholder(ready)).toBeVisible();
    await expect.poll(() => sidebar.evaluate((element) => {
      const menu = element.children[1];
      const buttons = [...menu.querySelectorAll("button")];
      return buttons.length === 5 && buttons.every((button) => {
        const rect = button.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight
          && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }) && element.children[2].getBoundingClientRect().top >= menu.getBoundingClientRect().bottom;
    })).toBe(true);
  }

  await sidebar.getByRole("button", { name: "Markdown memory", exact: true }).click();
  await expect(sidebar.getByPlaceholder("Search all contents…")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText("Browse memory files", { exact: true }).click();
  await expect(page.getByRole("main").getByPlaceholder("Search all contents…")).toBeVisible();
  await page.setViewportSize({ width: 1115, height: 700 });
  await expect(sidebar.getByPlaceholder("Search all contents…")).toBeVisible();
});
