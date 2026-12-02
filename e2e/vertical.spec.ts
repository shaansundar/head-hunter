import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("new vertical (ADR 010)", () => {
  test("Tracks opens it; describing a role starts the thinking screen", async ({ page }) => {
    seed("reset");
    seed("tracks");
    await page.goto("/tracks");
    await page.getByTestId("new-vertical").click();
    await expect(page.getByTestId("v-describe")).toBeVisible();
    await expect(page.getByText("What kind of role should I hunt for?")).toBeVisible();
    await expect(page.getByTestId("v-existing")).toHaveCount(0); // the only track is still proposed
    await page.keyboard.press("Enter");
    await expect(page.getByText("Describe the role first.")).toBeVisible();
    await page.getByTestId("v-request").fill("Solutions engineer at developer-tools startups");
    await page.keyboard.press("Enter");
    // No worker in the e2e: the planner's job waits, and the screen says what it's doing.
    await expect(page.getByTestId("v-thinking")).toBeVisible();
    await expect(page.getByTestId("v-request-shown")).toHaveText("Solutions engineer at developer-tools startups");
    await expect(page.getByTestId("v-activity")).toContainText("Reading your profile and your tracks");
    // Coming back resumes it.
    await page.goto("/tracks/new");
    await expect(page.getByTestId("v-thinking")).toBeVisible();
  });

  test("questions flow by keyboard, the draft is reviewed and edited, and confirming starts the hunt", async ({
    page,
  }) => {
    seed("reset");
    const { id } = seed<{ id: string }>("vertical");
    await page.goto("/tracks/new");
    await expect(page.getByTestId("v-understood")).toContainText("Solutions Engineer at developer-tools companies");
    const q = page.getByTestId("q-question");
    // The overlap choice comes first, then the honest weak-fit check.
    await expect(q).toContainText("You already have a track for “Forward Deployed Engineer”");
    await page.keyboard.press("b"); // Start a separate track
    await expect(q).toContainText("Your profile is a weak fit for this role today");
    await expect(q).toContainText("Main gaps: Quota.");
    await page.keyboard.press("a"); // Yes, hunt for it anyway
    await expect(q).toContainText("What kind of company would you like?");
    await page.getByTestId("q-input").fill("Seed to Series B devtools");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("v-drafting")).toBeVisible();
    await expect(page.getByTestId("v-activity")).toContainText("Reading your 3 answers");

    // The worker drafts the track; the screen picks it up.
    seed("vertical-draft", id);
    const review = page.getByTestId("v-review");
    await expect(review).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("v-title")).toHaveValue("Solutions Engineer – Developer Tools");
    await expect(review).toContainText("weak fit");
    await expect(review).toContainText("Ran the partner integrations programme");
    await expect(review).toContainText("EUR 60,000–85,000 a year");
    await expect(page.getByTestId("v-search-titles")).toHaveValue("Solutions Engineer, Sales Engineer");
    await page.getByTestId("v-title").fill("Solutions Engineer");
    await page.getByTestId("v-search-exclude").fill("intern, sdr");
    await page.getByTestId("v-confirm").click();
    await expect(page.getByTestId("v-saving")).toBeVisible();

    seed("vertical-finish", id);
    await expect(page.getByTestId("v-done")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Hunting for “Solutions Engineer”")).toBeVisible();
    await page.getByTestId("v-see-tracks").click();
    const card = page.getByTestId("track-card").filter({ hasText: "Solutions Engineer" });
    await expect(card).toContainText("your request");
    await expect(page.getByText("active (2)")).toBeVisible();
  });
});
