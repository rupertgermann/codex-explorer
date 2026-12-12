import { expect, test } from "@playwright/test";

test("opens a new search hit from a stale session index without fetching transcript images", async ({ page }) => {
  await page.route("**/api/sessions", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), sessions: [] } });
  });
  await page.route("**/api/sessions/document?*", async (route) => {
    const response = await route.fetch();
    const session = await response.json();
    session.entries[0].text += "\n\n![Image description](https://external.invalid/pixel.png)";
    await route.fulfill({ response, json: session });
  });
  let externalRequests = 0;
  await page.route("https://external.invalid/**", (route) => {
    externalRequests++;
    return route.abort();
  });

  await page.goto("/");
  await page.keyboard.press("Meta+k");
  await page.getByRole("searchbox", { name: "Search all Codex data" }).fill("atlas");
  await page.getByRole("main").getByRole("button", { name: "Search everything", exact: true }).click();
  await page.getByRole("button", { name: /atlas-project/ }).click();

  const transcript = page.getByRole("region", { name: "Session transcript" });
  await expect(transcript.getByText("[Image description]", { exact: true })).toBeVisible();
  await expect(transcript.locator("img")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /atlas-project.*atlas-session/ })).toHaveAttribute("aria-current", "true");
  expect(externalRequests).toBe(0);
});
