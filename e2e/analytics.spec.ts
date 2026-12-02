import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test("analytics shows funnels, cost per application and scorer agreement from the raw tables", async ({ page }) => {
  seed("reset");
  seed("analytics");
  await page.goto("/analytics");
  const row = page.getByTestId("funnel-track").getByRole("row", { name: /Analytics Engineer/ });
  // matched 3 · shortlisted 2 · packaged 2 · applied 2 · responded 1 (50%)
  await expect(row).toContainText("3");
  await expect(row).toContainText("50%");
  await expect(page.getByTestId("funnel-source")).toContainText("greenhouse");
  await expect(page.getByTestId("cost")).toContainText("2 submitted applications");
  await expect(page.getByTestId("cost")).toContainText("$0.90 per application");
  await expect(page.getByTestId("agreement")).toContainText("100%");
  await expect(page.getByTestId("metric").filter({ hasText: "Median time to response" })).toContainText("2.0 days");
  await expect(page.getByTestId("metric").filter({ hasText: "Duplicate applications" })).toContainText("0");
});
