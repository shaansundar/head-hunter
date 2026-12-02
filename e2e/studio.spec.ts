import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("Resume Studio", () => {
  let ids: { masterId: string; trackId: string };
  test.beforeAll(() => {
    seed("reset");
    ids = seed("studio");
  });

  test("live preview renders and updates under 500 ms for a typical edit", async ({ page }) => {
    await page.goto(`/studio?doc=${ids.masterId}`);
    await expect(page.getByTestId("preview").locator("svg").first()).toBeVisible({ timeout: 20_000 });
    // The master is a working copy: no page limit (ADR 011).
    await expect(page.getByTestId("fit-status")).toContainText("1 page, no limit");
    await expect(page.getByTestId("fit-status")).toContainText("no orphans");

    // Measure an edit → preview round trip (debounce excluded): the server reports render time.
    const before = await page.getByTestId("preview").innerHTML();
    const content = page.locator(".cm-content");
    await content.click();
    await page.keyboard.press("ControlOrMeta+End");
    const responsePromise = page.waitForResponse((r) => r.url().includes("/api/studio/preview"));
    const t0 = Date.now();
    await page.keyboard.type("\n## Interests {#interests}\nChess and long-distance cycling. {#int-p}\n");
    const res = await responsePromise;
    const json = (await res.json()) as { ms: number; ok: boolean };
    const roundTrip = Date.now() - t0 - 250; // minus the debounce window
    expect(json.ok).toBe(true);
    expect(json.ms).toBeLessThan(500);
    expect(roundTrip).toBeLessThan(1500);
    // Typst SVG draws glyphs as paths, so compare the rendering itself and the outline.
    await expect
      .poll(async () => (await page.getByTestId("preview").innerHTML()) !== before, { timeout: 5000 })
      .toBe(true);
    await expect(page.getByTestId("outline")).toContainText("Interests");
  });

  test("save, compile with auto-fit and lint, and open the PDF", async ({ page }) => {
    await page.goto(`/studio?doc=${ids.masterId}`);
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\n## Languages {#languages}\n- English, Hindi, Tamil {#lang-1}\n");
    await page.getByTestId("studio-save").click();
    await expect(page.getByText("Revision saved")).toBeVisible();
    await page.getByTestId("studio-compile").click();
    await expect(page.getByTestId("fit-status")).toContainText("ATS ✓", { timeout: 30_000 });
    const pdfHref = await page.getByTestId("studio-pdf").getAttribute("href");
    const pdf = await page.request.get(pdfHref!);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");
    expect((await pdf.body()).subarray(0, 4).toString()).toBe("%PDF");
    const rmd = await page.request.get(`/api/studio/docs/${ids.masterId}?export=rmd`);
    expect(await rmd.text()).toContain("## Languages {#languages}");
    const zip = await page.request.get(`/api/studio/docs/${ids.masterId}?export=zip`);
    expect((await zip.body()).subarray(0, 2).toString()).toBe("PK");
  });

  test("a fork shows its changes, pushes one to the parent and rebases", async ({ page }) => {
    await page.goto(`/studio?doc=${ids.trackId}`);
    await expect(page.getByTestId("preview").locator("svg").first()).toBeVisible({ timeout: 20_000 });
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\n## Projects {#projects}\n- Open-source dbt package for data contracts. {#proj-1}\n");
    await page.getByTestId("studio-save").click();
    await expect(page.getByText("Revision saved")).toBeVisible();
    await page.getByRole("button", { name: "changes" }).click();
    await expect(page.getByTestId("hunk")).toHaveCount(1);
    await expect(page.getByTestId("changes")).toContainText("Master resume");
    await page.getByRole("button", { name: "Push to parent" }).click();
    await expect(page.getByText("Pushed to parent")).toBeVisible();
    // The master moved (it received the hunk and the earlier edit), so the fork is behind.
    await page.reload();
    await page.getByRole("button", { name: "changes" }).click();
    await page.getByRole("button", { name: /Rebase on parent/ }).click();
    await expect(page.getByText("Rebased onto the parent")).toBeVisible();
    await expect(page.getByTestId("changes")).toContainText("up to date");
    const master = await page.request.get(`/api/studio/docs/${ids.masterId}?export=rmd`);
    expect(await master.text()).toContain("data contracts");
  });
});
