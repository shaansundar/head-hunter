import { expect, test } from "@playwright/test";
import { seed } from "./helpers";

const RANGE = "http://127.0.0.1:3739";

test.describe("Practice range and application evidence", () => {
  test("range forms validate like real ATSs and confirm after a complete submit", async ({ page, request }) => {
    await request.post(`${RANGE}/__range/reset`);
    await page.goto(`${RANGE}/greenhouse/acme/jobs/1001`);
    await page.getByRole("button", { name: "Submit Application" }).click();
    await expect(page.getByRole("alert").first()).toContainText("This field is required.");
    await page.getByLabel("First Name *").fill("Priya");
    await page.getByLabel("Last Name *").fill("Raman");
    await page.getByLabel("Email *").fill("priya.raman@example.com");
    await page
      .getByLabel("Resume/CV *")
      .setInputFiles({ name: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
    await page.getByLabel("Are you currently based in Bengaluru? *").selectOption({ label: "Yes" });
    await page
      .getByLabel("Will you now or in the future require sponsorship for a visa? *")
      .selectOption({ label: "No" });
    await page.getByLabel("What is your notice period? *").fill("60 days");
    await page.getByRole("button", { name: "Submit Application" }).click();
    await expect(page.getByRole("heading", { name: "Thank you for applying to Acme!" })).toBeVisible();
    const subs = (await (await request.get(`${RANGE}/__range/submissions`)).json()) as unknown[];
    expect(subs).toHaveLength(1);
  });

  test("an application submitted through the pipeline shows its evidence gallery and confirmation on the job page", async ({
    page,
    request,
  }) => {
    await request.post(`${RANGE}/__range/reset`);
    seed("reset");
    const s = seed<{ postingId: string; status: string }>("applied");
    expect(s.status).toBe("submitted");
    await page.goto(`/jobs/${s.postingId}`);
    const card = page.getByTestId("package");
    await expect(card).toContainText("submitted");
    const gallery = card.getByTestId("evidence");
    await expect(gallery).toContainText("Confirmed by form");
    await expect(gallery.getByRole("img")).toHaveCount(2);
    const src = await gallery.getByRole("img").first().getAttribute("src");
    const img = await request.get(src!);
    expect(img.headers()["content-type"]).toContain("image/png");
    await gallery.getByText("Form values as submitted").click();
    await expect(gallery).toContainText('"first_name": "Priya"');
  });
});
