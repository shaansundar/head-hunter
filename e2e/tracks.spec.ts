import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("Tracks", () => {
  test("a proposed track shows its evidence and gaps; approving it forks a track master resume", async ({ page }) => {
    seed("reset");
    const ids = seed<{ trackId: string; ref: string }>("tracks");
    await page.goto("/tracks");
    const card = page.getByTestId("track-card").first();
    await expect(card).toContainText("Analytics Engineer");
    await expect(card).toContainText("Built the metrics layer");
    await expect(card).toContainText(ids.ref);
    await expect(card).toContainText("LookML");
    await expect(card).toContainText("EUR 60,000–85,000");
    await card.getByTestId("track-approve").click();
    await expect(page.getByText("Track approved")).toBeVisible();
    // The worker carries out the approval (fork the track master); simulate it here.
    seed("apply-approvals");
    await page.reload();
    await expect(page.getByText("active (1)")).toBeVisible();
    const link = page.getByRole("link", { name: "Track master resume" });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/studio\?doc=/);
    await expect(page.getByText("Analytics Engineer (track master)").first()).toBeVisible();
  });
  test("once tracks exist the button asks for a review, and only one Strategist run at a time", async ({ page }) => {
    seed("reset");
    seed("tracks");
    await page.goto("/tracks");
    const button = page.getByTestId("propose-tracks");
    await expect(button).toHaveText("Review tracks");
    await button.click();
    await expect(page.getByText("The Career Strategist is reviewing your tracks.")).toBeVisible();
    // Queued (no worker in the e2e): the page says so and the button waits.
    await expect(page.getByTestId("strategist-busy")).toBeVisible();
    await expect(button).toBeDisabled();
    await expect(button).toContainText("Strategist working");
    const again = await page.request.post("/api/tracks");
    expect(again.status()).toBe(409);
  });
});
