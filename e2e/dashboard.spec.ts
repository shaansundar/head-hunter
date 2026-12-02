import { expect, test } from "@playwright/test";
import { hh } from "./helpers";

test.describe("dashboard shell", () => {
  test.afterAll(() => {
    hh("resume");
  });

  test("every SPEC §13 page renders", async ({ page }) => {
    for (const path of [
      "/",
      "/inbox",
      "/pipeline",
      "/profile",
      "/tracks",
      "/studio",
      "/outreach",
      "/companies",
      "/analytics",
      "/runs",
      "/settings",
    ]) {
      const res = await page.goto(path);
      expect(res?.status(), path).toBe(200);
      await expect(page.locator("h1").first()).toBeVisible();
    }
  });

  test("hh pause shows up live in the header over SSE", async ({ page }) => {
    hh("resume");
    await page.goto("/");
    await expect(page.getByTestId("pause-state")).toContainText("running");
    await page.waitForTimeout(1000);
    hh("pause");
    await expect(page.getByTestId("pause-state")).toContainText("PAUSED", { timeout: 10_000 });
    hh("resume");
    await expect(page.getByTestId("pause-state")).toContainText("running", { timeout: 10_000 });
  });

  test("the dashboard kill switch blocks and lifts", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("pause-toggle").click();
    await expect(page.getByTestId("pause-state")).toContainText("PAUSED", { timeout: 10_000 });
    await page.getByTestId("pause-toggle").click();
    await expect(page.getByTestId("pause-state")).toContainText("running", { timeout: 10_000 });
  });

  test("Settings → Models saves model and effort per agent", async ({ page }) => {
    await page.goto("/settings");
    await page.getByTestId("model-scorer").selectOption("claude-haiku-5-5");
    await page.getByTestId("effort-scorer").selectOption("medium");
    await page.getByTestId("save-models").click();
    await expect(page.getByText("Saved agents")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("model-scorer")).toHaveValue("claude-haiku-5-5");
    await page.getByTestId("model-scorer").selectOption("claude-opus-5-5");
    await page.getByTestId("effort-scorer").selectOption("low");
    await page.getByTestId("save-models").click();
  });
});
