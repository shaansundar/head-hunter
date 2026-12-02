import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { describe, expect, it } from "vitest";
import {
  fetchFormQuestions,
  formLocator,
  parseAshbyForm,
  parseGreenhouseQuestions,
  parseLeverApplyPage,
} from "./questions";

const Q = path.join(repoRoot(), "fixtures", "questions");
const read = (f: string) => fs.readFileSync(path.join(Q, f), "utf8");

describe("form questions (recorded from live ATS endpoints)", () => {
  it("locates forms from apply URLs", () => {
    expect(formLocator({ applyUrl: "https://job-boards.greenhouse.io/gitlab/jobs/8940982002" })).toEqual({
      ats: "greenhouse",
      slug: "gitlab",
      jobId: "8940982002",
    });
    expect(formLocator({ url: "https://jobs.lever.co/spotify/2a55d6c9-c564-443a-be3e-a3851db5a93b" })).toMatchObject({
      ats: "lever",
      slug: "spotify",
    });
    expect(
      formLocator({ applyUrl: "https://jobs.ashbyhq.com/ramp/34413f8d-26bf-4bbc-8ade-eb309a0e2245/application" }),
    ).toMatchObject({ ats: "ashby", slug: "ramp" });
    expect(formLocator({ applyUrl: "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/123" })).toBeNull();
  });

  it("parses Greenhouse questions, standard fields, selects and EEO", () => {
    const qs = parseGreenhouseQuestions(JSON.parse(read("greenhouse.json")));
    const by = (k: string) => qs.find((q) => q.key === k)!;
    expect(by("first_name")).toMatchObject({ standard: "first_name", required: true, type: "text" });
    expect(by("resume")).toMatchObject({ standard: "resume", type: "file", required: true });
    expect(by("cover_letter")).toMatchObject({ standard: "cover_letter", required: false });
    expect(qs.find((q) => q.label === "LinkedIn Profile")!.standard).toBe("linkedin");
    const blr = qs.find((q) => q.label.startsWith("Are you currently based in Bangalore"))!;
    expect(blr).toMatchObject({ type: "select", required: true });
    expect(blr.options!.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(qs.filter((q) => q.group === "eeo").length).toBeGreaterThan(0);
    expect(qs.find((q) => q.label.includes("sponsorship"))!.options!.length).toBe(7);
  });

  it("parses Lever's embedded card and survey templates", () => {
    const qs = parseLeverApplyPage(read("lever-apply.html"));
    expect(qs.find((q) => q.key === "urls[LinkedIn]")!.standard).toBe("linkedin");
    expect(qs.find((q) => q.key === "name")!.standard).toBe("full_name");
    const prev = qs.find((q) => q.label.includes("previously employed by Spotify"))!;
    expect(prev).toMatchObject({ type: "multi_select", required: true, group: "Previous Spotify Employment" });
    expect(prev.key).toMatch(/^cards\[[0-9a-f-]+\]\[field0\]$/);
    expect(qs.filter((q) => q.group === "eeo").length).toBe(7);
  });

  it("parses Ashby's application form", () => {
    const qs = parseAshbyForm(JSON.parse(read("ashby.json")));
    expect(qs.find((q) => q.key === "_systemfield_email")!.standard).toBe("email");
    expect(qs.find((q) => q.key === "_systemfield_resume")).toMatchObject({ type: "file", standard: "resume" });
    expect(qs.find((q) => q.label === "LinkedIn Profile")).toMatchObject({ standard: "linkedin", required: true });
    expect(qs.filter((q) => q.type === "boolean")).toHaveLength(2);
    expect(qs.filter((q) => q.type === "textarea").length).toBeGreaterThanOrEqual(3);
  });

  it("fetches through the right endpoint per ATS", async () => {
    const urls: string[] = [];
    const fake = async (url: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("greenhouse")) return new Response(read("greenhouse.json"));
      if (url.includes("lever")) return new Response(read("lever-apply.html"));
      return new Response(read("ashby.json"));
    };
    expect(
      (await fetchFormQuestions(fake, { applyUrl: "https://boards.greenhouse.io/gitlab/jobs/8940982002" }))!.questions
        .length,
    ).toBeGreaterThan(10);
    await fetchFormQuestions(fake, { applyUrl: "https://jobs.lever.co/spotify/2a55d6c9-c564-443a-be3e-a3851db5a93b" });
    await fetchFormQuestions(fake, { applyUrl: "https://jobs.ashbyhq.com/ramp/34413f8d-26bf-4bbc-8ade-eb309a0e2245" });
    expect(urls).toEqual([
      "GET https://boards-api.greenhouse.io/v1/boards/gitlab/jobs/8940982002?questions=true",
      "GET https://jobs.lever.co/spotify/2a55d6c9-c564-443a-be3e-a3851db5a93b/apply",
      "POST https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting",
    ]);
  });
});
