import { expect, test, type Page } from "@playwright/test";
import type { SessionDetail } from "../../lib/sessions";

const atlas = "2026/08/30/atlas.jsonl";
const scan = (page: Page) => page.getByRole("button", { name: "Scan complete transcript" });
const success = (page: Page) => page.getByText(/Scanned the complete transcript/);

async function readAtlasDetail(page: Page): Promise<SessionDetail> {
  const response = await page.request.get("/api/sessions/document", { params: { path: atlas } });
  return response.json();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/sessions/document?*", async route => {
    if (new URL(route.request().url()).searchParams.get("path") !== atlas) return route.continue();
    const response = await route.fetch();
    const detail: SessionDetail = await response.json();
    detail.truncated = detail.truncation.scanLimitReached = true;
    await route.fulfill({ response, json: detail });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Session archive", exact: true }).click();
  await page.getByRole("button", { name: /^atlas-project User atlas-session/ }).click();
  await expect(scan(page)).toBeEnabled();
});

test("an early end leaves retry available, then a split UTF-8 entry and final session succeed", async ({ page }) => {
  const { entries, ...session } = await readAtlasDetail(page);
  await page.evaluate(({ session, entry }) => {
    const original = window.fetch;
    let attempt = 0;
    window.fetch = async (input, init) => {
      if (!String(input).includes("/api/sessions/transcript?")) return original(input, init);
      const progress = JSON.stringify({ type: "progress", scannedBytes: 4, totalBytes: 10 }) + "\n";
      if (++attempt === 1) return new Response(progress);
      const line = JSON.stringify({ type: "entry", entry: { ...entry, text: "Recovered 🦊" } });
      const bytes = new TextEncoder().encode(line + "\n" + progress + JSON.stringify({ type: "complete", session }));
      const split = bytes.indexOf(0xf0) + 2;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, split));
          controller.enqueue(bytes.slice(split, -8));
          controller.enqueue(bytes.slice(-8));
          controller.close();
        },
      }));
    };
  }, { session, entry: entries[0] });
  await scan(page).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(/incomplete|ended before/i);
  await expect(success(page)).toHaveCount(0);
  await scan(page).click();
  await expect(success(page)).toContainText("1 visible");
  await expect(page.getByRole("region", { name: "Session transcript" })).toContainText("Recovered 🦊");
  await expect(scan(page)).toHaveCount(0);
});

test("the archive endpoint completes a scan of the selected transcript", async ({ page }) => {
  await scan(page).click();
  await expect(success(page)).toContainText("2 visible");
  await expect(page.getByRole("region", { name: "Session transcript" })).toContainText("Investigate the atlas workflow");
});

for (const label of ["explicit scan error", "missing event breakdown", "missing message count"]) test(`${label} never announces success`, async ({ page }) => {
  const session = await readAtlasDetail(page);
  const update = label === "explicit scan error"
    ? { type: "error", error: "Archive unavailable" }
    : { type: "complete", session: label === "missing event breakdown"
      ? { ...session, eventTypes: undefined }
      : { ...session, metrics: { ...session.metrics, userMessages: undefined } } };
  const message = label === "explicit scan error" ? "Archive unavailable" : "incomplete";
  await page.route("**/api/sessions/transcript?*", route => route.fulfill({
    contentType: "application/x-ndjson", body: JSON.stringify(update) + "\n",
  }));
  await scan(page).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(message);
  await expect(scan(page)).toBeEnabled();
  await expect(success(page)).toHaveCount(0);
});

for (const action of ["cancel", "switch before error", "switch before completion", "empty refresh"]) test(`ignore late scan updates after ${action}`, async ({ page }) => {
  const session = action === "switch before completion" || action === "empty refresh" ? await readAtlasDetail(page) : null;
  await page.evaluate(session => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (!String(input).includes("/api/sessions/transcript?")) return original(input, init);
      // This transport deliberately delivers another update after abort.
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"progress","scannedBytes":4,"totalBytes":10}\n'));
          window.addEventListener("finish-scan", () => {
            if (!session) return controller.error(new Error("Late scan failure"));
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "complete", session })));
            controller.close();
          }, { once: true });
        },
      }));
    };
  }, session);
  await scan(page).click();
  await expect(page.getByText("40%", { exact: true })).toBeVisible();
  if (action === "empty refresh") {
    await page.route("**/api/sessions?refresh=1", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), sessions: [] } });
    });
    await page.getByRole("button", { name: "Refresh index" }).click();
    await expect(page.locator("#session-document")).toContainText("No sessions found");
  } else if (action !== "cancel") {
    await page.getByRole("button", { name: /^usage .*usage-fixture/ }).click();
    await expect(page.locator("#session-document")).toContainText("usage-fixture.jsonl");
  } else await page.getByRole("button", { name: "Cancel scan" }).click();
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("finish-scan"));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  if (action === "cancel") await expect(scan(page)).toBeEnabled();
  else await expect(page.locator("#session-document")).toContainText(action === "empty refresh" ? "No sessions found" : "usage-fixture.jsonl");
  await expect(page.getByText("Late scan failure")).toHaveCount(0);
  await expect(success(page)).toHaveCount(0);
});
