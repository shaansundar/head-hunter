import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

interface State {
  approvals: { id: string; status: string; reason_chip: string | null; edits: { text?: string } | null }[];
  tasks: { id: string; status: string; answer: unknown }[];
  jobs: { name: string; n: number }[];
  paused: boolean;
}

test.describe("Inbox", () => {
  test("keyboard approve, reject with a reason chip, edit outreach, bulk-approve tier A, answer a question", async ({
    page,
  }) => {
    seed("reset");
    const ids = seed<{ a1: string; a2: string; b1: string; outreach: string; task: string }>("inbox");
    await page.goto("/inbox");
    const cards = page.getByTestId("approval-card");
    await expect(cards).toHaveCount(4);
    await expect(page.getByTestId("notification").filter({ hasText: "Interview invite: Acme" })).toBeVisible();
    await expect(page.getByText("Approve all tier A")).toBeVisible();

    // Select Initech, reject with "r" and a reason chip.
    const initech = cards.filter({ hasText: "Apply: Initech" });
    await initech.getByText("Strong match at Initech").click();
    await page.keyboard.press("r");
    await initech.getByRole("button", { name: "seniority", exact: true }).click();
    await expect(page.getByText("Rejected: Apply: Initech · Data Engineer")).toBeVisible();
    await expect(cards).toHaveCount(3);

    // Select Acme and approve with "a".
    await cards.filter({ hasText: "Apply: Acme" }).getByText("Strong match at Acme").click();
    await page.keyboard.press("a");
    await expect(page.getByText("Approved: Apply: Acme · Data Engineer")).toBeVisible();
    await expect(cards).toHaveCount(2);

    // Edit the outreach draft before approving.
    const outreach = cards.filter({ hasText: "Email Priya (Acme)" });
    await outreach.getByRole("button", { name: "Edit" }).click();
    await outreach.getByTestId("edit-text").fill("Hi Priya, a shorter note.");
    await outreach.getByRole("button", { name: "Approve with edit" }).click();
    await expect(page.getByText("Approved: Email Priya (Acme)")).toBeVisible();

    // Bulk approve the remaining tier-A application.
    await page.getByRole("button", { name: "Approve all tier A" }).click();
    await expect(page.getByText("Approved 1 tier-A applications")).toBeVisible();
    await expect(page.getByText("Nothing waiting for you.")).toBeVisible();

    // Answer the question task.
    const task = page.getByTestId("task-card").filter({ hasText: "relocate" });
    await task.getByRole("button", { name: "Yes" }).click();
    await task.getByTestId("widget-submit").click();
    await expect(page.getByText("No open tasks.")).toBeVisible();

    const s = seed<State>("state");
    const by = Object.fromEntries(s.approvals.map((a) => [a.id, a]));
    expect(by[ids.b1]).toMatchObject({ status: "rejected", reason_chip: "seniority" });
    expect(by[ids.a1]!.status).toBe("approved");
    expect(by[ids.a2]!.status).toBe("approved");
    expect(by[ids.outreach]).toMatchObject({ status: "approved", edits: { text: "Hi Priya, a shorter note." } });
    expect(s.tasks.find((t) => t.id === ids.task)).toMatchObject({
      status: "resolved",
      answer: { kind: "value", value: "yes" },
    });
    // Every decision is handed to the worker.
    expect(s.jobs.find((j) => j.name === "approval.apply")?.n).toBe(4);
  });
});

test.describe("Mission Control", () => {
  test("shows cap meters, alerts and the kill switch", async ({ page }) => {
    seed("reset");
    seed("inbox");
    try {
      await page.goto("/");
      await expect(page.getByTestId("cap-meter")).toHaveCount(7);
      await expect(page.getByText("Applications").first()).toBeVisible();
      await expect(page.getByText("Waiting for you")).toBeVisible();
      await expect(page.getByTestId("alerts")).toContainText("Interview invite: Acme");
      await page.getByTestId("kill-switch").click();
      await expect(page.getByTestId("pause-state")).toContainText("PAUSED");
      await expect(page.getByTestId("alerts")).toContainText("Global pause is on");
      expect(seed<State>("state").paused).toBe(true);
      await page.getByTestId("kill-switch").click();
      await expect(page.getByTestId("pause-state")).toContainText("running");
    } finally {
      seed("unpause");
    }
  });
});
