import { describe, expect, it } from "vitest";
import { normalizeQuestion } from "../../db/src/repos/question-bank";
import { gradeExtraction } from "./evals/profile-builder";
import { normalizeYm } from "./profile-builder";

describe("profile builder helpers", () => {
  it("normalizes dates", () => {
    expect(normalizeYm("Mar 2021")).toBe("2021-03");
    expect(normalizeYm("Sept 2019")).toBe("2019-09");
    expect(normalizeYm("04/2020")).toBe("2020-04");
    expect(normalizeYm("2016")).toBe("2016");
    expect(normalizeYm("2021-3")).toBe("2021-03");
    expect(normalizeYm("Present")).toBeNull();
    expect(normalizeYm(null)).toBeNull();
  });

  it("grades extractions field by field", () => {
    const labels = {
      basics: { name: "Kavya Nair", email: "k@example.net", phone: "+91 97777 33333", location: "Bengaluru" },
      experiences: [{ title: "Staff SRE", org: "Adventure Works Cloud", start: "2020-04", end: null, achievements: 1 }],
      skills: ["Go"],
      education: [],
      certifications: [],
    };
    const ex = {
      basics: {
        name: "Kavya Nair",
        headline: null,
        email: "k@example.net",
        phone: "9777733333",
        location: "Bengaluru, Karnataka",
        summary: null,
      },
      links: [],
      experiences: [
        {
          title: "Staff SRE",
          org: "Adventure Works Cloud",
          location: null,
          start: "04/2020",
          end: "present",
          employmentType: null,
          tools: [],
          achievements: [{ text: "x", quote: null, metricValue: null, metricUnit: null, skills: [] }],
        },
      ],
      skills: [{ name: "Golang (Go)", category: "Languages", years: null }],
      education: [],
      certifications: [],
      projects: [],
      publications: [],
      awards: [],
      logistics: { noticePeriodDays: null, currentCtc: null, expectedCtc: null },
      confidence: 1,
      warnings: [],
    };
    const g = gradeExtraction(ex, labels);
    expect(g.accuracy).toBe(1);
    const bad = gradeExtraction({ ...ex, experiences: [] }, labels);
    expect(bad.accuracy).toBeLessThan(0.6);
  });

  it("normalizes form questions", () => {
    expect(normalizeQuestion("What is your notice period? (required) *")).toBe("what is your notice period");
    expect(normalizeQuestion("Please share your  current CTC")).toBe("share your current ctc");
  });
});
