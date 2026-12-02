import { describe, expect, it } from "vitest";
import { cutshort, jsonLdJobs, naukri, parseSiteCards } from "./connectors/browser-sites";
import type { RawPosting } from "./types";

const LD = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@type": "ItemList",
  itemListElement: [
    {
      "@type": "ListItem",
      position: 1,
      item: {
        "@type": "JobPosting",
        title: "Senior Data Engineer",
        url: "/job-listings-senior-data-engineer-acme-bengaluru-123",
        identifier: { value: "123" },
        hiringOrganization: { name: "Acme &amp; Co" },
        jobLocation: { address: { addressLocality: "Bengaluru", addressRegion: "Karnataka" } },
        datePosted: "2026-11-28",
        description: "<p>dbt and Snowflake</p>",
      },
    },
    {
      "@type": "ListItem",
      position: 2,
      item: {
        "@type": "JobPosting",
        title: "Analytics Engineer",
        url: "https://example.com/j/2",
        hiringOrganization: { name: "Globex" },
        jobLocationType: "TELECOMMUTE",
      },
    },
  ],
})}</script></head><body></body></html>`;

const NAUKRI_CARDS = `<div class="srp-jobtuple-wrapper" data-job-id="991"><a class="title" href="https://www.naukri.com/job-listings-data-engineer-initech-bengaluru-991">Data Engineer</a><a class="comp-name">Initech</a><span class="locWdth">Bengaluru</span><span class="sal-wrap">25-35 Lacs PA</span><span class="job-post-day">2 Days Ago</span></div>
<div class="srp-jobtuple-wrapper" data-job-id="992"><a class="title" href="/job-listings-analytics-engineer-hooli-992">Analytics Engineer</a><a class="comp-name">Hooli</a><span class="locWdth">Hybrid - Bengaluru</span></div>`;

const CUTSHORT_CARDS = `<ul><li class="job-card"><a href="/job/Data-Engineer-Bengaluru-Bangalore-Vandelay-abc123"><h3>Data Engineer</h3></a><p class="company">Vandelay</p><span class="location">Bengaluru</span></li></ul>`;

async function collect(def: typeof naukri, html: Record<string, string>) {
  const out: RawPosting[] = [];
  for await (const r of def.sweep({
    fetch: async () => new Response(""),
    key: "t1",
    config: { keywords: ["data engineer"] },
    render: async (u) => html[u] ?? "",
  }))
    out.push(r);
  return out;
}

describe("browser job-site connectors (Naukri, Instahyre, Cutshort)", () => {
  it("prefers JSON-LD JobPostings (ItemList, entities, remote)", () => {
    const jobs = jsonLdJobs(LD, "https://www.naukri.com/data-engineer-jobs-in-bangalore");
    expect(jobs).toEqual([
      expect.objectContaining({
        id: "123",
        title: "Senior Data Engineer",
        company: "Acme & Co",
        location: "Bengaluru, Karnataka",
        url: "https://www.naukri.com/job-listings-senior-data-engineer-acme-bengaluru-123",
        description: "dbt and Snowflake",
      }),
      expect.objectContaining({ title: "Analytics Engineer", company: "Globex", location: "Remote" }),
    ]);
  });

  it("falls back to card markup", () => {
    expect(
      parseSiteCards("naukri", NAUKRI_CARDS, "https://www.naukri.com/x").map((c) => [
        c.id,
        c.title,
        c.company,
        c.location,
        c.url,
      ]),
    ).toEqual([
      [
        "991",
        "Data Engineer",
        "Initech",
        "Bengaluru",
        "https://www.naukri.com/job-listings-data-engineer-initech-bengaluru-991",
      ],
      [
        "992",
        "Analytics Engineer",
        "Hooli",
        "Hybrid - Bengaluru",
        "https://www.naukri.com/job-listings-analytics-engineer-hooli-992",
      ],
    ]);
    expect(parseSiteCards("cutshort", CUTSHORT_CARDS, "https://cutshort.io/jobs/x")[0]).toMatchObject({
      title: "Data Engineer",
      company: "Vandelay",
      url: "https://cutshort.io/job/Data-Engineer-Bengaluru-Bangalore-Vandelay-abc123",
    });
  });

  it("sweeps through the renderer (browser queue only) and refuses to run without one", async () => {
    const out = await collect(naukri, { "https://www.naukri.com/data-engineer-jobs-in-bangalore": NAUKRI_CARDS });
    expect(out.map((r) => r.company)).toEqual(["Initech", "Hooli"]);
    expect(out[0]).toMatchObject({ salaryText: "25-35 Lacs PA", applyUrl: expect.stringContaining("job-listings") });
    expect(
      (
        await collect(cutshort, {
          "https://cutshort.io/jobs/data-engineer-jobs-in-bangalore-bengaluru": CUTSHORT_CARDS,
        })
      )[0]!.title,
    ).toBe("Data Engineer");
    const it = naukri
      .sweep({ fetch: async () => new Response(""), key: "t", config: { keywords: ["x"] } })
      [Symbol.asyncIterator]();
    await expect(it.next()).rejects.toThrow(/browser queue/);
  });
});
