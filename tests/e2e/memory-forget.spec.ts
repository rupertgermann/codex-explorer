import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

test("selects, refreshes and cancels Project Forget while protecting unsaved editor changes", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Markdown memory" }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.locator("textarea");
  const original = await editor.inputValue();
  await editor.fill(`${original}\nUnsaved editor work.\n`);
  await expect(page.getByRole("button", { name: "Forget project…" })).toBeDisabled();
  await editor.fill(original);
  await page.getByRole("button", { name: "Forget project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Forget project…" });
  const directory = dialog.getByLabel("Project directory", { exact: true });
  await expect(directory).toBeEnabled();
  await expect(dialog.locator('datalist option[value="/work/app"]')).toHaveCount(1);
  await directory.fill("/work/app");
  await dialog.getByRole("button", { name: "Preview project" }).click();
  await expect(dialog.getByText("Matching stage1_outputs (2)")).toBeVisible();
  await expect(dialog.getByText("Retained Memories and evidence (1)")).toBeVisible();
  await expect(dialog.getByText(/2 matching sessions stay untouched/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply Forget plan" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await expect(dialog.getByRole("button", { name: "Refresh preview" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(editor).toHaveValue(original);
});

test("previews, applies, and manually rechecks one visible Summary Memory", async ({ page }) => {
  const invalid = await page.request.post("/api/memory/forget", { data: { action: "apply", plan: {} } });
  expect(invalid.status()).toBe(400);
  await expect(invalid.json()).resolves.toEqual({ error: "A valid confirmed Forget plan is required." });

  await page.goto("/");
  await page.getByRole("button", { name: "Markdown memory" }).click();
  await page.getByRole("button", { name: /memory_summary\.md/ }).click();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete orphaned file…" })).toHaveCount(0);
  await page.getByRole("button", { name: "Preview" }).click();

  await page.getByRole("button", { name: "Forget…" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Forget this Memory?" });
  await expect(dialog.getByText("Confirm the durable sources")).toBeVisible();
  const source = dialog.getByRole("checkbox");
  const update = dialog.getByRole("button", { name: "Update plan" });
  const apply = dialog.getByRole("button", { name: "Apply Forget plan" });
  await expect(source).not.toBeChecked();
  await expect(update).toBeDisabled();
  await source.check();
  await update.click();
  await expect(dialog.getByText("Exact affected sections (5)")).toBeVisible();
  await expect(apply).toBeEnabled();
  await source.uncheck();
  await expect(apply).toBeDisabled();
  await expect(dialog.getByText(/Exact affected sections/)).toHaveCount(0);
  await source.check();
  await expect(apply).toBeDisabled();
  await update.click();
  await apply.click();

  await expect(dialog.getByText("Memory removed and verified. Delete tombstone written.")).toBeVisible();
  await expect(dialog.getByText("memory_summary.md", { exact: true }).last()).toBeVisible();
  await dialog.getByRole("button", { name: "Recheck now" }).click();
  await expect(dialog.getByText("No positive copy currently appears in the Memory corpus.")).toBeVisible();
});

test("Memory preview displays the image description without contacting the image server", async ({ page }) => {
  const requests: string[] = [];
  await page.route("https://external.invalid/**", route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Markdown memory" }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Memory Markdown").fill("![Project diagram](https://external.invalid/diagram.png)");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Memory preview" });
  await expect(preview).toContainText("Project diagram");
  await expect(preview.locator("img")).toHaveCount(0);
  expect(requests).toEqual([]);
});

test("reaches orphan deletion only through the dedicated advanced workflow", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Markdown memory" }).click();
  await page.getByRole("combobox").selectOption("rollout_summaries");
  await page.getByRole("button", { name: /rollout_summaries\/orphan\.md/ }).click();

  await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  await page.getByText("Advanced cleanup", { exact: true }).click();
  await page.getByRole("button", { name: "Delete orphaned file…" }).click();

  const dialog = page.getByRole("dialog", { name: "Delete orphaned file?" });
  await expect(dialog.getByText("rollout_summaries/orphan.md", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Revision [0-9a-f]{64}/)).toBeVisible();
  await expect(dialog.getByText("No blockers found. This file is an eligible orphan.")).toBeVisible();
  const apply = dialog.getByRole("button", { name: "Delete confirmed orphan" });
  await expect(apply).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /I confirm/ }).check();
  await expect(apply).toBeEnabled();
  await apply.click();

  await expect(dialog.getByText("The confirmed orphan file was deleted.")).toBeVisible();
  await expect(page.getByRole("button", { name: /rollout_summaries\/orphan\.md/ })).toHaveCount(0);
});

test("Project Forget identifies the surviving link and blocks confirmation", async ({ page }) => {
  const neighbor = "/tmp/codex-explorer-e2e-home/memories/rollout_summaries/neighbor.md";
  const original = readFileSync(neighbor, "utf8");
  try {
    writeFileSync(neighbor, original + "\nSee [evidence](app.md).\n");
    await page.goto("/");
    await page.getByRole("button", { name: "Markdown memory" }).click();
    await page.getByRole("button", { name: "Forget project…" }).click();
    const dialog = page.getByRole("dialog", { name: "Forget project…" });
    await dialog.getByLabel("Project directory", { exact: true }).fill("/work/app");
    await dialog.getByRole("button", { name: "Preview project" }).click();
    await expect(dialog.getByText(/shared source .*app\.md.*referenced by rollout_summaries\/neighbor\.md/)).toBeVisible();
    await expect(dialog.getByLabel("Confirm project directory", { exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Apply Forget plan" })).toBeDisabled();
  } finally {
    writeFileSync(neighbor, original);
  }
});

test("applies a Project Forget plan after exact directory confirmation and shows the verified result", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Markdown memory" }).click();
  await page.getByRole("button", { name: "Forget project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Forget project…" });
  await dialog.getByLabel("Project directory", { exact: true }).fill("/work/app");
  await dialog.getByRole("button", { name: "Preview project" }).click();
  await expect(dialog.getByText("Matching stage1_outputs (2)")).toBeVisible();
  const apply = dialog.getByRole("button", { name: "Apply Forget plan" });
  const confirmation = dialog.getByLabel("Confirm project directory", { exact: true });
  await expect(apply).toBeDisabled();
  await confirmation.fill("/work/application");
  await expect(apply).toBeDisabled();
  await confirmation.fill("/work/app");
  await expect(apply).toBeEnabled();
  await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await expect(confirmation).toHaveValue("");
  await expect(apply).toBeDisabled();
  await confirmation.fill("/work/app");
  await apply.click();
  await expect(dialog.getByText("Memory removed and verified. Delete tombstone written.")).toBeVisible();
  await expect(dialog.getByText("Verified Markdown in /tmp/codex-explorer-e2e-home/memories. Other stores were left untouched. Codex may regenerate Memories.")).toBeVisible();
  await expect(dialog.getByText("Removed and verified 2 rows in stage1_outputs at /tmp/codex-explorer-e2e-home/memories_1.sqlite.")).toBeVisible();
  const alternate = "/tmp/codex-explorer-e2e-home/memories_v2";
  expect(readdirSync(alternate)).toEqual(["memory_summary.md"]);
  expect(readFileSync(alternate + "/memory_summary.md", "utf8")).toBe("- Keep project routing deterministic.\n");
  await expect(dialog.getByText(/^Backup:/)).toBeVisible();
  await expect(dialog.getByText(/^Tombstone:/)).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("region", { name: "Memory preview" }).getByRole("listitem").filter({ hasText: "Preserve accessible keyboard navigation." })).toBeVisible();
});
