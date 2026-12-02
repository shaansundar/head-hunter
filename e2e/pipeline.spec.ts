import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("Pipeline, job detail and companies", () => {
  let ids: { postingA: string; matchA: string };
  test.beforeAll(() => {
    seed("reset");
    ids = seed("pipeline");
  });

  test("kanban shows tiered lanes and dragging a card to Approved records the verdict", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto("/pipeline");
    await expect(page.getByTestId("lane-A")).toContainText("Senior Analytics Engineer");
    await expect(page.getByTestId("lane-B")).toContainText("Analytics Engineer II");
    await expect(page.getByTestId("lane-C")).toContainText("Junior Data Analyst");
    const card = page.getByTestId("lane-B").getByTestId("kanban-card").first();
    const target = page.getByTestId("lane-approved");
    const from = (await card.boundingBox())!;
    const to = (await target.boundingBox())!;
    await page.mouse.move(from.x + from.width - 12, from.y + from.height - 6);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width + 10, from.y + from.height, { steps: 5 });
    await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 15 });
    await page.mouse.up();
    await expect(page.getByTestId("lane-approved")).toContainText("Analytics Engineer II", { timeout: 10_000 });
    await expect(page.getByText("Scorer agreement")).toBeVisible();
  });

  test("table view filters by tier", async ({ page }) => {
    await page.goto("/pipeline?view=table&tier=A");
    await expect(page.getByRole("link", { name: "Senior Analytics Engineer" })).toBeVisible();
    await expect(page.getByText("Junior Data Analyst")).toHaveCount(0);
  });

  test("job detail shows the score breakdown, filters and sightings; skip asks for a reason chip", async ({ page }) => {
    await page.goto(`/jobs/${ids.postingA}`);
    await expect(page.getByTestId("match-card")).toContainText("tier A");
    await expect(page.getByTestId("match-card")).toContainText("trackAlignment");
    await expect(page.getByTestId("match-card")).toContainText("Lead with the dbt migration");
    await expect(page.getByText("Eligibility filters")).toBeVisible();
    await page.getByTestId("verdict-skip").click();
    await expect(page.getByTestId("reason-chips")).toBeVisible();
    await page.getByTestId("reason-chips").getByRole("button", { name: "comp", exact: true }).click();
    await expect(page.getByText("Skipped: comp")).toBeVisible();
  });

  test("companies page lists the watchlist and source health", async ({ page }) => {
    await page.goto("/companies");
    await expect(page.getByTestId("company-row").first()).toContainText("Northwind");
    await expect(page.getByTestId("company-row").first()).toContainText("greenhouse: northwind");
    await expect(page.getByText("Sources")).toBeVisible();
  });
});
