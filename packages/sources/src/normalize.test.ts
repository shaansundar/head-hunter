import { DEFAULT_LOCATION_POLICY } from "@hh/core";
import { describe, expect, it } from "vitest";
import { type FilterPosting, globalFilters, requiredLanguages, trackFilters } from "./filters";
import { htmlToMarkdown } from "./html";
import {
  detectSeniority,
  fingerprint,
  normalizeCompany,
  normalizeRaw,
  normalizeTitle,
  parseLocation,
  parseRemoteScope,
  parseSalary,
} from "./normalize/index";
import { relevantToTrack } from "./pipeline";
import { detectAtsInHtml, slugCandidates } from "./resolve-ats";
import type { RawPosting } from "./types";

const NOW = new Date("2026-12-01T06:00:00Z");

function raw(over: Partial<RawPosting>): RawPosting {
  return { externalId: "1", url: null, title: "Data Engineer", company: "Acme", locations: [], raw: {}, ...over };
}
function fp(over: Partial<RawPosting>): FilterPosting {
  const n = normalizeRaw(raw(over));
  return { ...n, closed: false, firstSeenAt: NOW, postedAt: n.postedAt ?? NOW };
}
const ctx = {
  policy: DEFAULT_LOCATION_POLICY,
  companyBlocklisted: false,
  recentApplicationsToCompany: 0,
  languages: ["english"],
  compFloorUsd: { india: null, remote: null },
  now: NOW,
};

describe("location parsing", () => {
  it.each([
    ["Bangalore, India", "Bengaluru"],
    ["Bengaluru, Karnataka", "Bengaluru"],
    ["Whitefield, Bangalore", "Bengaluru"],
    ["Electronic City", "Bengaluru"],
    ["Outer Ring Road, BLR", "Bengaluru"],
    ["Karnataka, India", "Bengaluru"],
    ["Mumbai, Maharashtra, India", "Mumbai"],
    ["Gurgaon", "Gurugram"],
    ["Berlin, Germany", "Berlin"],
    ["New York, NY", "New York"],
  ])("%s → %s", (input, city) => {
    expect(parseLocation(input).city).toBe(city);
  });
  it("maps countries to regions", () => {
    expect(parseLocation("Dubai, UAE")).toMatchObject({ country: "AE", region: "Middle East" });
    expect(parseLocation("Singapore")).toMatchObject({ country: "SG", region: "SEA" });
    expect(parseLocation("London, United Kingdom")).toMatchObject({ country: "GB", region: "UK" });
    expect(parseLocation("Remote (EMEA)").remote).toBe(true);
  });
});

describe("remote scope", () => {
  it.each([
    ["Worldwide", "worldwide", true, false],
    ["Anywhere in the world", "worldwide", true, false],
    ["Remote - India", "countries", true, false],
    ["IST overlap required", "timezone", true, false],
    ["APAC", "regions", true, false],
    ["USA Only", "countries", false, true],
    ["Remote (US)", "countries", false, true],
    ["UK Only", "countries", false, true],
    ["Must reside in Germany", "countries", false, true],
    ["Remote (EMEA)", "regions", null, false],
    ["Latin America Only", "regions", false, true],
    ["Europe Only", "regions", false, true],
    ["Europe, EMEA, Germany, European timezones", "regions", null, false],
    ["US or Canada", "countries", false, true],
    ["United States, India", "countries", true, false],
  ])("%s", (text, kind, includesIndia, excludesIndia) => {
    const s = parseRemoteScope(text);
    expect(s.kind).toBe(kind);
    expect(s.includesIndia).toBe(includesIndia);
    expect(s.excludesIndia).toBe(excludesIndia);
  });
});

describe("titles, companies, salary", () => {
  it("normalizes titles and detects seniority", () => {
    expect(normalizeTitle("Sr. Data Engineer (m/w/d)")).toBe("data engineer");
    expect(normalizeTitle("Senior Software Engineer - Remote")).toBe("software engineer");
    expect(normalizeTitle("Staff SRE")).toBe("site reliability engineer");
    expect(normalizeTitle("Backend Engineer - Platform Security")).not.toBe(
      normalizeTitle("Backend Engineer - Data Platform"),
    );
    expect(normalizeTitle("Customer Activation Manager | Enterprise")).not.toBe(
      normalizeTitle("Customer Activation Manager | Mid-Market"),
    );
    expect(normalizeTitle("Data Engineer - Bangalore")).toBe("data engineer");
    expect(normalizeTitle("Data Engineer | Remote, EMEA")).toBe("data engineer");
    expect(detectSeniority("Praktikum Marketing")).toBe("intern");
    expect(detectSeniority("Head of Data")).toBe("director");
    expect(detectSeniority("Senior Analytics Engineer")).toBe("senior");
    expect(normalizeCompany("Acme Technologies Pvt. Ltd.")).toBe("acme");
  });
  it("parses salary strings", () => {
    expect(parseSalary("$120k - $150k")).toEqual({ min: 120000, max: 150000, currency: "USD", period: "year" });
    expect(parseSalary("€5,000/month")).toMatchObject({ min: 5000, currency: "EUR", period: "month" });
    expect(parseSalary("₹30 - 45 LPA")).toMatchObject({ min: 3_000_000, max: 4_500_000, currency: "INR" });
    expect(parseSalary("competitive")).toBeNull();
  });
  it("fingerprints the same role from two sources identically and different roles differently", () => {
    const a = normalizeRaw(
      raw({ title: "Senior Data Engineer", company: "Acme Inc", locations: ["Bangalore, India"] }),
    );
    const b = normalizeRaw(raw({ title: "Sr. Data Engineer", company: "ACME", locations: ["Bengaluru"] }));
    const c = normalizeRaw(raw({ title: "Data Engineer", company: "Acme", locations: ["Pune"] }));
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(fingerprint(c));
    const d = normalizeRaw(raw({ title: "Data Engineer", company: "Acme", locations: ["Bangalore, India"] }));
    expect(fingerprint(a)).not.toBe(fingerprint(d)); // senior vs not: different roles
  });
  it("converts description HTML (including escaped HTML) to markdown", () => {
    const md = htmlToMarkdown(
      "&lt;h2&gt;About&lt;/h2&gt;&lt;p&gt;We &lt;strong&gt;build&lt;/strong&gt; things.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Python&lt;/li&gt;&lt;li&gt;SQL&lt;/li&gt;&lt;/ul&gt;",
    );
    expect(md).toContain("### About");
    expect(md).toContain("We **build** things.");
    expect(md).toContain("- Python");
  });
});

describe("hard filters (SPEC §8.5): location policy", () => {
  it("keeps onsite/hybrid only in Bengaluru", () => {
    expect(globalFilters(fp({ locations: ["Bangalore, India"], workplaceHint: "onsite" }), ctx).passed).toBe(true);
    expect(globalFilters(fp({ locations: ["Whitefield"], workplaceHint: "hybrid" }), ctx).passed).toBe(true);
    for (const loc of ["Mumbai, India", "Berlin, Germany", "London", "Pune", "Singapore", "Dubai"]) {
      for (const wp of ["onsite", "hybrid"] as const) {
        const r = globalFilters(fp({ locations: [loc], workplaceHint: wp }), ctx);
        expect(r.passed, `${wp} ${loc}`).toBe(false);
        expect(r.reasons).toContain("location");
      }
    }
  });
  it("always filters country-restricted remote that excludes India", () => {
    for (const hint of [
      "USA Only",
      "US only",
      "Remote (US)",
      "UK Only",
      "Must reside in Germany",
      "Canada only",
      "US or Canada",
    ]) {
      const r = globalFilters(fp({ remote: true, remoteHint: hint }), ctx);
      expect(r.passed, hint).toBe(false);
      expect(r.reasons).toContain("remote_scope");
    }
  });
  it("passes remote roles open to India and marks region-limited ones unclear", () => {
    for (const hint of ["Worldwide", "Anywhere", "India", "APAC", "IST overlap"]) {
      expect(globalFilters(fp({ remote: true, remoteHint: hint }), ctx), hint).toMatchObject({
        passed: true,
        eligibility: "eligible",
      });
    }
    for (const hint of ["Remote (EMEA)", "Europe"]) {
      expect(globalFilters(fp({ remote: true, remoteHint: hint }), ctx), hint).toMatchObject({
        passed: true,
        eligibility: "unclear",
      });
    }
    expect(globalFilters(fp({ remote: true }), ctx)).toMatchObject({ passed: true, eligibility: "unclear" });
  });
  it("detects remote-ness from the location string and filters 'United States' remote roles", () => {
    const r = globalFilters(fp({ locations: ["Remote - United States"] }), ctx);
    expect(r.reasons).toContain("remote_scope");
  });
  it("filters blocklisted companies, company caps, stale postings, required languages and low salaries", () => {
    expect(
      globalFilters(fp({ remote: true, remoteHint: "Worldwide" }), { ...ctx, companyBlocklisted: true }).reasons,
    ).toEqual(["blocklisted"]);
    expect(
      globalFilters(fp({ remote: true, remoteHint: "Worldwide" }), { ...ctx, recentApplicationsToCompany: 2 }).reasons,
    ).toEqual(["company_cap"]);
    const old = { ...fp({ remote: true, remoteHint: "Worldwide" }), postedAt: new Date("2026-10-01") };
    expect(globalFilters(old, ctx).reasons).toEqual(["stale"]);
    expect(
      globalFilters(
        fp({ remote: true, remoteHint: "Worldwide", descriptionText: "Fluent German (C1) is required." }),
        ctx,
      ).reasons,
    ).toEqual(["language"]);
    const low = fp({
      remote: true,
      remoteHint: "Worldwide",
      salary: { min: 20000, max: 30000, currency: "USD", period: "year" },
    });
    expect(globalFilters(low, { ...ctx, compFloorUsd: { india: null, remote: 60000 } }).reasons).toEqual(["comp"]);
    expect(globalFilters(low, ctx).passed).toBe(true); // no floor set → no comp filter
  });
  it("detects language requirements", () => {
    expect(requiredLanguages("Native French speaker")).toEqual(["french"]);
    expect(requiredLanguages("German is a plus")).toEqual([]);
    expect(requiredLanguages("You must speak Japanese fluently")).toEqual(["japanese"]);
  });
  it("applies per-track exclusion keywords and seniority range", () => {
    const p = fp({ title: "Data Engineering Intern", remote: true, remoteHint: "Worldwide" });
    expect(trackFilters(p, { exclude: ["intern"], seniority: "IC4" }).reasons).toContain("excluded_keyword");
    expect(trackFilters(p, { exclude: [], seniority: "IC4" }).reasons).toContain("seniority");
    expect(trackFilters(fp({ title: "Senior Data Engineer" }), { exclude: [], seniority: "IC4" }).passed).toBe(true);
    expect(trackFilters(fp({ title: "VP of Engineering" }), { exclude: [], seniority: "IC4" }).reasons).toContain(
      "seniority",
    );
  });
  it("matches postings to track titles and keywords", () => {
    const s = { titles: ["Analytics Engineer", "Senior Data Engineer"], keywords: ["dbt"] };
    expect(relevantToTrack({ title: "Analytics Engineer II", titleNorm: "analytics engineer" }, s)).toBe(true);
    expect(relevantToTrack({ title: "Data Engineer, Platform", titleNorm: "data engineer platform" }, s)).toBe(true);
    expect(relevantToTrack({ title: "Account Executive", titleNorm: "account executive" }, s)).toBe(false);
  });
});

describe("ATS resolution", () => {
  it("detects ATS boards in careers pages", () => {
    expect(detectAtsInHtml('<a href="https://boards.greenhouse.io/acme/jobs/123">')).toMatchObject({
      atsType: "greenhouse",
      atsSlug: "acme",
    });
    expect(detectAtsInHtml('<iframe src="https://jobs.lever.co/acme-inc">')).toMatchObject({
      atsType: "lever",
      atsSlug: "acme-inc",
    });
    expect(detectAtsInHtml("https://jobs.ashbyhq.com/Ramp/abc")).toMatchObject({ atsType: "ashby", atsSlug: "ramp" });
    expect(detectAtsInHtml("https://acme.wd5.myworkdayjobs.com/en-US/External/job/1")).toMatchObject({
      atsType: "workday",
      atsSlug: "acme.wd5/External",
    });
    expect(detectAtsInHtml("https://acme.recruitee.com/o/x")).toMatchObject({ atsType: "recruitee", atsSlug: "acme" });
    expect(detectAtsInHtml("<p>no ats here</p>")).toBeNull();
  });
  it("builds slug candidates from name and domain", () => {
    expect(slugCandidates("Acme Corp", "acme.io")).toEqual(expect.arrayContaining(["acme", "acmecorp", "acme-corp"]));
  });
});
