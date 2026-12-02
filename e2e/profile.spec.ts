import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("profile and questionnaire", () => {
  test("confirm-facts: accept and reject resume facts", async ({ page }) => {
    seed("facts");
    await page.goto("/profile?tab=facts&verified=false");
    await expect(page.getByTestId("fact-card")).toHaveCount(3);
    await expect(page.getByText("Reduced nightly ETL runtime")).toBeVisible();
    await page.getByTestId("fact-card").filter({ hasText: "Spark" }).getByTestId("fact-reject").click();
    await expect(page.getByTestId("fact-card")).toHaveCount(2);
    await page
      .getByTestId("fact-card")
      .filter({ hasText: "Data Engineer @ Contoso" })
      .getByTestId("fact-accept")
      .click();
    await expect(page.getByTestId("fact-card")).toHaveCount(1);
  });

  test("questionnaire: the resume comes first, then a wait screen with named steps", async ({ page }) => {
    seed("reset");
    await page.goto("/profile");
    await expect(page.getByTestId("q-resume")).toBeVisible();
    await expect(page.getByText("Let's start with your resume")).toBeVisible();
    // No LinkedIn session in the test database: it says so, and the resume alone will be used.
    await expect(page.getByTestId("q-linkedin-status")).toContainText("LinkedIn isn't signed in");
    await page.getByTestId("q-resume-file").setInputFiles({
      name: "priya.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Priya Raman\nSenior Data Engineer, Northwind Payments, 2021 - present"),
    });
    await expect(page.getByTestId("q-preparing")).toBeVisible();
    await expect(page.getByTestId("q-step-resume")).toHaveAttribute("data-status", "running");
    await expect(page.getByTestId("q-step-resume")).toContainText("priya.txt");
    await expect(page.getByTestId("q-step-linkedin")).toHaveAttribute("data-status", "skipped");
    await expect(page.getByTestId("q-step-analysis")).toHaveAttribute("data-status", "pending");
    // The tabs stay one click away.
    await page.getByRole("link", { name: "Profile tabs" }).click();
    await expect(page.getByRole("link", { name: "facts" })).toBeVisible();
  });

  test("questionnaire: keyboard answers flow question to question, into the review and the save", async ({ page }) => {
    seed("questionnaire");
    await page.goto("/profile");
    const q = page.getByTestId("q-question");
    await expect(q).toContainText("When did you start at Northwind Payments?");
    await expect(page.getByTestId("q-sources")).toContainText("Resume: Mar 2021");
    await expect(page.getByTestId("q-sources")).toContainText("LinkedIn: Jan 2021");
    await page.keyboard.press("b"); // Jan 2021 (LinkedIn), then on to the next question
    await expect(q).toContainText("What's your notice period?");
    await page.getByTestId("q-input").fill("60");
    await page.keyboard.press("Enter");
    await expect(q).toContainText("Which roles should we target?");
    // Back to the previous question keeps its answer; Enter keeps it and moves on.
    await page.getByTestId("q-back").click();
    await expect(page.getByTestId("q-input")).toHaveValue("60");
    await page.keyboard.press("Enter");
    await expect(q).toContainText("Which roles should we target?");
    await page.keyboard.press("a");
    await page.keyboard.press("b");
    await page.keyboard.press("Enter");
    const review = page.getByTestId("q-review");
    await expect(review).toBeVisible();
    await expect(review).toContainText("Senior Data Engineer · Northwind Payments");
    await expect(review).toContainText("Jan 2021 – present");
    await expect(review).toContainText("Notice period (days)");
    await expect(review).toContainText("60");
    await expect(review).toContainText("Analytics Engineer, Data Platform Lead");
    await expect(page.getByTestId("q-progress")).toHaveAttribute("style", /scaleX\(0\.95\)/);
    await page.getByTestId("q-finish").click();
    await expect(page.getByTestId("q-saving")).toBeVisible(); // the worker writes the profile (not running here)
  });

  test("questionnaire: an answer in your own words waits for the follow-up", async ({ page }) => {
    seed("questionnaire");
    await page.goto("/profile");
    await expect(page.getByTestId("q-question")).toContainText("Northwind Payments");
    await page.getByTestId("q-explain").click();
    await page.getByTestId("q-explain-input").fill("I joined in January, the offer letter says March");
    await page.keyboard.press("Enter");
    await page.getByTestId("q-input").fill("30");
    await page.keyboard.press("Enter");
    await page.getByTestId("q-skip").click();
    // Nothing left to ask, but the free-text answer is still being interpreted.
    await expect(page.getByTestId("q-thinking")).toBeVisible();
    await expect(page.getByText("Thinking about your answer…")).toBeVisible();
  });

  test("location policy is prefilled with the intake decisions and validates on save", async ({ page }) => {
    await page.goto("/profile?tab=preferences");
    const editor = page.getByTestId("location-policy");
    await expect(editor).toHaveValue(/Bengaluru/);
    await expect(editor).toHaveValue(/preferred_employer_regions/);
    await page.getByRole("button", { name: "Save location policy" }).click();
    await expect(page.getByText("Location policy saved")).toBeVisible();
  });

  test("logistics tab lists the India form fields", async ({ page }) => {
    await page.goto("/profile?tab=logistics");
    for (const k of ["current_ctc", "expected_ctc", "notice_period_days", "work_authorization"]) {
      await expect(page.getByText(k, { exact: true })).toBeVisible();
    }
  });
});
