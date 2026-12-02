import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FinalSubmitRefusedError, PageActions } from "./actions";
import { adapterFor } from "./adapters/index";
import { detect } from "./detect";
import { Pacer } from "./pacing";
import { BrowserManager } from "./runtime";
import { snapshot } from "./snapshot";
import { startPracticeRange } from "./testing/range-server";

const PDF = path.join(os.tmpdir(), "hh-range-resume.pdf");
const files = { resume: PDF, cover_letter: null };

describe("browser runtime on the practice range", () => {
  let range: Awaited<ReturnType<typeof startPracticeRange>>;
  let b: BrowserManager;
  beforeAll(async () => {
    fs.writeFileSync(PDF, "%PDF-1.7\n% range test\n");
    range = await startPracticeRange(3791);
    b = new BrowserManager({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "hh-chrome-")),
      headless: true,
      lock: false,
    });
  });
  beforeEach(async () => {
    await fetch(`${range.url}/__range/reset`, { method: "POST" });
  });
  afterAll(async () => {
    await b.close();
    await range.close();
  });

  it("snapshots with stable refs, labels, required flags and the final-submit marker", async () => {
    await b.withPage("greenhouse", async (page) => {
      await page.goto(`${range.url}/greenhouse/acme/jobs/1001`);
      const s1 = await snapshot(page);
      const first = s1.elements.find((e) => e.name === "first_name")!;
      expect(first).toMatchObject({ role: "textbox", label: "First Name *", required: true });
      expect(s1.elements.find((e) => e.name === "question_101")).toMatchObject({
        role: "combobox",
        options: ["Select...", "Yes", "No"],
      });
      expect(s1.elements.find((e) => e.name === "resume")).toMatchObject({ role: "file", required: true });
      expect(s1.elements.filter((e) => e.finalSubmit).map((e) => e.label)).toEqual(["Submit Application"]);
      const s2 = await snapshot(page);
      expect(s2.elements.find((e) => e.name === "first_name")!.ref).toBe(first.ref);
    });
  });

  it("refuses the final submit through click(), fills by answers, and confirms after the gated submit", async () => {
    await b.withPage("greenhouse", async (page) => {
      const actions = new PageActions(page, new Pacer("none"));
      const adapter = adapterFor("greenhouse")!;
      await adapter.open(page, actions, `${range.url}/greenhouse/acme/jobs/1001`);
      const report = await adapter.fill(page, actions, {
        files,
        answers: [
          { key: "first_name", label: "First Name", type: "text", value: "Priya", display: null },
          { key: "last_name", label: "Last Name", type: "text", value: "Raman", display: null },
          { key: "email", label: "Email", type: "text", value: "priya.raman@example.com", display: null },
          { key: "phone", label: "Phone", type: "text", value: "+91 90000 11111", display: null },
          { key: "resume", label: "Resume/CV", type: "file", value: "artifact", display: null, standard: "resume" },
          {
            key: "question_100",
            label: "LinkedIn Profile",
            type: "text",
            value: "https://linkedin.com/in/x",
            display: null,
          },
          {
            key: "question_101",
            label: "Are you currently based in Bengaluru?",
            type: "select",
            value: "1",
            display: "Yes",
          },
          { key: "question_102", label: "Sponsorship", type: "select", value: "0", display: "No" },
          { key: "question_104", label: "Notice period", type: "text", value: "60 days", display: null },
          {
            key: "veteran_status",
            label: "VeteranStatus",
            type: "select",
            value: "1",
            display: "I am not a protected veteran",
          },
        ],
      });
      expect(report.missing).toEqual([]);
      expect(report.unhandled).toEqual([]);
      expect(report.uploads).toEqual([{ key: "resume", ok: true, verified: expect.any(String) }]);
      const submit = (await snapshot(page)).elements.find((e) => e.finalSubmit)!;
      await expect(actions.click(submit.ref)).rejects.toBeInstanceOf(FinalSubmitRefusedError);
      expect(range.submissions).toHaveLength(0);
      await actions.clickFinalSubmit();
      await page.waitForURL(/confirmation/);
      const d = await detect(page);
      expect(d.confirmation.matched).toBe(true);
      expect(range.submissions).toHaveLength(1);
      expect(range.submissions[0]!.fields).toMatchObject({
        first_name: "Priya",
        question_101: "1",
        question_102: "0",
        question_104: "60 days",
      });
      expect(range.submissions[0]!.files.resume![0]!.name).toBe("hh-range-resume.pdf");
    });
  });

  it("fills Lever radios and Ashby yes/no buttons; Ashby confirms inline", async () => {
    await b.withPage("lever", async (page) => {
      const actions = new PageActions(page, new Pacer("none"));
      await adapterFor("lever")!.open(page, actions, `${range.url}/lever/acme/2a55d6c9-0000-4000-8000-000000000001`);
      const r = await adapterFor("lever")!.fill(page, actions, {
        files,
        answers: [
          { key: "resume", label: "Resume", type: "file", value: "a", display: null, standard: "resume" },
          { key: "name", label: "Full name", type: "text", value: "Priya Raman", display: null },
          { key: "email", label: "Email", type: "text", value: "priya.raman@example.com", display: null },
          { key: "urls[LinkedIn]", label: "LinkedIn", type: "text", value: "https://linkedin.com/in/x", display: null },
          { key: "cards[c1][field0]", label: "Previously employed", type: "select", value: "No", display: "No" },
          {
            key: "surveysResponses[s1][responses][field0]",
            label: "Gender",
            type: "select",
            value: "I prefer not to say",
            display: "I prefer not to say",
          },
        ],
      });
      expect(r.missing).toEqual([]);
      expect(r.unhandled).toEqual([]);
      await actions.clickFinalSubmit();
      await page.waitForURL(/thanks/);
      expect((await detect(page)).confirmation.matched).toBe(true);
    });
    await b.withPage("ashby", async (page) => {
      const actions = new PageActions(page, new Pacer("none"));
      await adapterFor("ashby")!.open(page, actions, `${range.url}/ashby/acme/34413f8d-0000-4000-8000-000000000002`);
      const r = await adapterFor("ashby")!.fill(page, actions, {
        files,
        answers: [
          { key: "_systemfield_name", label: "Legal Name", type: "text", value: "Priya Raman", display: null },
          { key: "_systemfield_email", label: "Email", type: "text", value: "priya.raman@example.com", display: null },
          { key: "4b71793a-phone", label: "Phone", type: "text", value: "+91 90000 11111", display: null },
          { key: "_systemfield_resume", label: "Resume", type: "file", value: "a", display: null, standard: "resume" },
          {
            key: "dc915b3a-linkedin",
            label: "LinkedIn",
            type: "text",
            value: "https://linkedin.com/in/x",
            display: null,
          },
          { key: "3080cfba-sql", label: "5 years SQL", type: "boolean", value: true, display: "Yes" },
        ],
      });
      expect(r.missing).toEqual([]);
      // The long-text custom question was not in the answers: it's left for the LLM / candidate.
      expect(r.unhandled.map((e) => e.name)).toEqual(["0086e069-model"]);
    });
  });

  it("detects a CAPTCHA, validation errors and a login wall", async () => {
    await b.withPage("captcha", async (page) => {
      await page.goto(`${range.url}/captcha/acme/jobs/1002`);
      expect((await detect(page)).captcha).toContain("recaptcha");
      await page.goto(`${range.url}/greenhouse/acme/jobs/1001`);
      await page.getByRole("button", { name: "Submit Application" }).click();
      const d = await detect(page);
      expect(d.validationErrors.length).toBeGreaterThanOrEqual(4);
      expect(d.confirmation.matched).toBe(false);
      await page.setContent(
        '<h1>Sign in</h1><form><input type="email"><input type="password"><button>Sign in</button></form>',
      );
      expect((await detect(page)).loginWall).toBe(true);
    });
  });
});
