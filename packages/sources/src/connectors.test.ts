import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { describe, expect, it } from "vitest";
import { CONNECTORS, parseHnComment, parseLinkedinGuest } from "./connectors/index";
import { normalizeRaw } from "./normalize/index";
import type { FetchLike, RawPosting } from "./types";

const FIX = path.join(repoRoot(), "fixtures", "postings");
const read = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");
const json = (f: string) => JSON.parse(read(f));

/** A fetch that serves recorded fixtures by URL pattern and records requests. */
function fixtureFetch(routes: [RegExp, () => string][]) {
  const seen: string[] = [];
  const f: FetchLike = async (url) => {
    seen.push(url);
    const hit = routes.find(([re]) => re.test(url));
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(hit[1](), { status: 200 });
  };
  return { f, seen };
}

async function collect(
  type: string,
  key: string,
  routes: [RegExp, () => string][],
  config: Record<string, unknown> = {},
) {
  const { f, seen } = fixtureFetch(routes);
  const out: RawPosting[] = [];
  for await (const r of CONNECTORS[type]!.sweep({ fetch: f, key, config: { delayMs: 0, ...config } })) out.push(r);
  return { out, seen };
}

/** Contract: every connector yields postings with id, title, company, a URL, and normalizes without throwing. */
function contract(out: RawPosting[]) {
  expect(out.length).toBeGreaterThan(0);
  for (const r of out) {
    expect(r.externalId).toBeTruthy();
    expect(r.title.trim()).toBeTruthy();
    expect(r.company.trim()).toBeTruthy();
    expect(r.url ?? r.applyUrl).toBeTruthy();
    const n = normalizeRaw(r);
    expect(n.titleNorm.length).toBeGreaterThan(0);
  }
}

describe("source connectors against recorded payloads", () => {
  it("greenhouse", async () => {
    const { out, seen } = await collect(
      "greenhouse",
      "gitlab",
      [[/boards-api\.greenhouse\.io/, () => read("greenhouse.json")]],
      { companyName: "GitLab" },
    );
    contract(out);
    expect(seen[0]).toContain("/boards/gitlab/jobs?content=true");
    expect(out[0]).toMatchObject({ atsType: "greenhouse", atsSlug: "gitlab", company: "GitLab" });
    expect(normalizeRaw(out[0]!).descriptionMd).not.toContain("&lt;");
    expect(normalizeRaw(out[0]!).inBengaluru).toBe(true); // "Bangalore, India"
  });
  it("lever (and the EU host)", async () => {
    const { out } = await collect("lever", "spotify", [[/api\.lever\.co/, () => read("lever.json")]]);
    contract(out);
    expect(out[0]).toMatchObject({ atsType: "lever", workplaceHint: "hybrid" });
    const eu = await collect("lever", "x", [[/api\.eu\.lever\.co/, () => read("lever.json")]], { region: "eu" });
    expect(eu.seen[0]).toContain("api.eu.lever.co");
  });
  it("ashby with compensation", async () => {
    const { out } = await collect("ashby", "ramp", [[/api\.ashbyhq\.com/, () => read("ashby.json")]]);
    contract(out);
    expect(out[0]!.salary).toMatchObject({ currency: "USD", period: "year" });
    expect(out[0]!.locations.length).toBeGreaterThan(1);
  });
  it("smartrecruiters list + detail", async () => {
    const f = json("smartrecruiters.json");
    const { out } = await collect("smartrecruiters", "BoschGroup", [
      [/postings\/\d+$/, () => JSON.stringify(f.detail)],
      [/postings\?limit/, () => JSON.stringify(f.list)],
    ]);
    contract(out);
    expect(out[0]!.seniorityHint).toBe("Internship");
    expect(normalizeRaw(out[0]!).seniority).toBe("intern");
  });
  it("workable widget", async () => {
    const { out } = await collect("workable", "skroutz", [[/apply\.workable\.com/, () => read("workable.json")]]);
    contract(out);
    expect(out[0]!.locations[0]).toContain("Athens");
  });
  it("recruitee", async () => {
    const { out } = await collect("recruitee", "bunq", [[/bunq\.recruitee\.com/, () => read("recruitee.json")]]);
    contract(out);
    expect(out[0]!.workplaceHint).toBe("hybrid");
  });
  it("personio XML", async () => {
    const { out } = await collect("personio", "personio", [[/jobs\.personio\.de\/xml/, () => read("personio.xml")]]);
    contract(out);
    expect(out[0]!.locations).toEqual(expect.arrayContaining(["Munich", "Berlin"]));
  });
  it("workday CXS (list + detail)", async () => {
    const f = json("workday.json");
    const { out } = await collect("workday", "workday.wd5/Workday", [
      [/\/jobs$/, () => JSON.stringify({ ...f.list, total: f.list.jobPostings.length })],
      [/\/job\//, () => JSON.stringify(f.detail)],
    ]);
    contract(out);
    expect(out[0]!.workplaceHint).toBe("hybrid"); // remoteType "Flex"
    expect(out[0]!.locations.length).toBeGreaterThan(1);
  });
  it("remoteok", async () => {
    const { out } = await collect("remoteok", "default", [[/remoteok\.com\/api/, () => read("remoteok.json")]]);
    contract(out);
    const n = normalizeRaw(out.find((o) => o.remoteHint === "UK Only")!);
    expect(n.remoteScope?.excludesIndia).toBe(true);
  });
  it("remotive", async () => {
    const { out } = await collect("remotive", "default", [[/remotive\.com/, () => read("remotive.json")]]);
    contract(out);
    expect(normalizeRaw(out[0]!).remoteScope?.kind).toBe("regions");
  });
  it("himalayas", async () => {
    const { out } = await collect("himalayas", "default", [[/himalayas\.app/, () => read("himalayas.json")]], {
      pages: 1,
    });
    contract(out);
    expect(normalizeRaw(out[0]!).remoteScope?.excludesIndia).toBe(true); // "United States only"
  });
  it("jobicy", async () => {
    const { out } = await collect("jobicy", "default", [[/jobicy\.com/, () => read("jobicy.json")]]);
    contract(out);
  });
  it("we work remotely RSS", async () => {
    const { out } = await collect("wwr", "default", [[/weworkremotely\.com/, () => read("wwr.rss")]]);
    contract(out);
    expect(out[0]!.company).toBe("Coupa");
    expect(normalizeRaw(out[0]!).remoteScope?.excludesIndia).toBe(true); // "USA Only"
  });
  it("arbeitnow", async () => {
    const { out } = await collect("arbeitnow", "default", [[/arbeitnow\.com/, () => read("arbeitnow.json")]]);
    contract(out);
  });
  it("hacker news who is hiring", async () => {
    const f = json("hn.json");
    const { out } = await collect("hn", "default", [
      [/search_by_date/, () => JSON.stringify(f.search)],
      [/items\//, () => JSON.stringify(f.item)],
    ]);
    contract(out);
    expect(out[0]).toMatchObject({ company: "Simple Analytics", title: "DevOps Engineer", remote: true });
    expect(normalizeRaw(out[0]!).remoteScope?.kind).toBe("worldwide");
  });
  it("linkedin guest search", async () => {
    const html = read("linkedin_guest.html");
    expect(parseLinkedinGuest(html).length).toBeGreaterThan(5);
    const { out } = await collect("linkedin_guest", "track1", [[/linkedin\.com\/jobs-guest/, () => html]], {
      keywords: ["data engineer"],
      locations: ["India"],
    });
    contract(out);
    expect(out[0]!.url).toContain("linkedin.com/jobs/view");
  });
  it("parses HN comment headers", () => {
    expect(parseHnComment("Acme | Senior Backend Engineer | Berlin, Germany | ONSITE | €90k")).toMatchObject({
      company: "Acme",
      title: "Senior Backend Engineer",
      locations: ["Berlin, Germany"],
      remote: false,
      salaryText: "€90k",
    });
  });
  it("probes ATS slugs", async () => {
    const { f } = fixtureFetch([[/boards-api\.greenhouse\.io\/v1\/boards\/gitlab/, () => read("greenhouse.json")]]);
    expect(await CONNECTORS.greenhouse!.probe!("gitlab", f)).toBe(true);
    expect(await CONNECTORS.greenhouse!.probe!("nope", f)).toBe(false);
  });
});
