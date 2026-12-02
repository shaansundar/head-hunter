import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

test.describe("Application packages", () => {
  test("a built package shows on the job page and in the inbox with its PDF; tier B can be built on request", async ({
    page,
    request,
  }) => {
    seed("reset");
    const s = seed<{ postingId: string; status: string; tierBPosting: string; tierBMatch: string }>("package");
    expect(s.status).toBe("pending_approval");

    await page.goto(`/jobs/${s.postingId}`);
    const card = page.getByTestId("package");
    await expect(card).toContainText("pending_approval");
    await expect(card).toContainText("Led with the metrics layer.");
    await expect(card).toContainText("Left out (no supporting fact): Kubernetes");
    await expect(card.getByTestId("package-audit")).toContainText("pass");
    await expect(card.getByTestId("package-research")).toContainText("Acme builds payments analytics.");
    const pdf = await card.getByTestId("package-resume").getAttribute("href");
    const res = await request.get(pdf!);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/pdf");

    await page.goto("/inbox");
    const approval = page.getByTestId("approval-card").filter({ hasText: "Apply: Acme · Senior Analytics Engineer" });
    await expect(approval).toBeVisible();
    await expect(approval.getByRole("link", { name: "Tailored resume (PDF)" })).toBeVisible();
    await expect(approval.getByRole("link", { name: "Job and diff" })).toHaveAttribute("href", `/jobs/${s.postingId}`);

    await page.goto(`/jobs/${s.tierBPosting}`);
    await page.getByTestId("build-package").click();
    await expect(page.getByText("Package queued")).toBeVisible();
    const state = seed<{ jobs: { name: string; n: number }[] }>("state");
    expect(state.jobs.find((j) => j.name === "package.build")?.n).toBe(1);
  });
});
