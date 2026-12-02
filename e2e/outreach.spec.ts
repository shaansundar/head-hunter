import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("Outreach", () => {
  test("the people CRM, threads with step states, and A/B variants", async ({ page }) => {
    seed("reset");
    seed("outreach");
    await page.goto("/outreach");
    const threads = page.getByTestId("thread");
    await expect(threads).toHaveCount(2);
    const email = threads.filter({ hasText: "Priya Sharma" });
    await expect(email).toContainText("Senior Data Engineer application");
    await expect(email).toContainText("pending approval");
    await expect(threads.filter({ hasText: "Rahul Menon" })).toContainText("invite accepted");
    const people = page.getByTestId("person");
    await expect(people.filter({ hasText: "Rahul Menon" })).toContainText("do not contact");
    await expect(people.filter({ hasText: "Priya Sharma" })).toContainText("verified");
    await expect(page.getByText("Variant A", { exact: true })).toBeVisible();
  });

  test("a tripped LinkedIn breaker shows on Mission Control and is acknowledged there", async ({ page }) => {
    seed("reset");
    seed("outreach");
    await page.goto("/");
    const alerts = page.getByTestId("alerts");
    await expect(alerts).toContainText("linkedin paused by its circuit breaker");
    await expect(alerts).toContainText("needs acknowledgement");
    await page.getByTestId("ack-linkedin").click();
    await expect(page.getByText("linkedin acknowledged")).toBeVisible();
    await expect(page.getByText("linkedin paused by its circuit breaker")).toHaveCount(0);
  });
});
