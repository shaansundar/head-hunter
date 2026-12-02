/**
 * Records small real payload samples from every public job source into fixtures/postings/ for connector contract
 * tests. Read-only public endpoints; run rarely (`pnpm exec tsx scripts/record-fixtures.ts [type]`).
 */
import fs from "node:fs";
import path from "node:path";

const OUT = path.join(process.cwd(), "fixtures", "postings");
const UA = { "User-Agent": "headhunter-local/0.1 (personal job search)" };

async function get(url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { ...UA, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res;
}

const trim = <T>(a: T[], n = 3) => a.slice(0, n);

const recorders: Record<string, () => Promise<{ file: string; body: string }>> = {
  greenhouse: async () => {
    const j = (await (await get("https://boards-api.greenhouse.io/v1/boards/gitlab/jobs?content=true")).json()) as {
      jobs: unknown[];
      meta: unknown;
    };
    return { file: "greenhouse.json", body: JSON.stringify({ jobs: trim(j.jobs), meta: j.meta }, null, 1) };
  },
  lever: async () => {
    const j = (await (await get("https://api.lever.co/v0/postings/spotify?mode=json&limit=3")).json()) as unknown[];
    return { file: "lever.json", body: JSON.stringify(trim(j), null, 1) };
  },
  ashby: async () => {
    const j = (await (
      await get("https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true")
    ).json()) as { jobs: unknown[] };
    return { file: "ashby.json", body: JSON.stringify({ jobs: trim(j.jobs) }, null, 1) };
  },
  smartrecruiters: async () => {
    const list = (await (
      await get("https://api.smartrecruiters.com/v1/companies/BoschGroup/postings?limit=3")
    ).json()) as { content: { id: string }[] };
    const detail = await (
      await get(`https://api.smartrecruiters.com/v1/companies/BoschGroup/postings/${list.content[0]!.id}`)
    ).json();
    return { file: "smartrecruiters.json", body: JSON.stringify({ list, detail }, null, 1) };
  },
  workable: async () => {
    const j = (await (await get("https://apply.workable.com/api/v1/widget/accounts/skroutz")).json()) as {
      name: string;
      jobs: unknown[];
    };
    return { file: "workable.json", body: JSON.stringify({ ...j, jobs: trim(j.jobs) }, null, 1) };
  },
  recruitee: async () => {
    const j = (await (await get("https://bunq.recruitee.com/api/offers/")).json()) as { offers: unknown[] };
    return { file: "recruitee.json", body: JSON.stringify({ offers: trim(j.offers, 2) }, null, 1) };
  },
  personio: async () => {
    const x = await (await get("https://personio.jobs.personio.de/xml")).text();
    return { file: "personio.xml", body: x };
  },
  workday: async () => {
    const url = "https://workday.wd5.myworkdayjobs.com/wday/cxs/workday/Workday/jobs";
    const list = (await (
      await get(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appliedFacets: {}, limit: 3, offset: 0, searchText: "" }),
      })
    ).json()) as { jobPostings: { externalPath: string }[]; total: number };
    const detail = await (
      await get(`https://workday.wd5.myworkdayjobs.com/wday/cxs/workday/Workday${list.jobPostings[0]!.externalPath}`)
    ).json();
    return { file: "workday.json", body: JSON.stringify({ list, detail }, null, 1) };
  },
  remoteok: async () => {
    const j = (await (await get("https://remoteok.com/api")).json()) as unknown[];
    return { file: "remoteok.json", body: JSON.stringify(trim(j, 4), null, 1) };
  },
  remotive: async () => {
    const j = (await (await get("https://remotive.com/api/remote-jobs?limit=3")).json()) as { jobs: unknown[] };
    return { file: "remotive.json", body: JSON.stringify({ jobs: trim(j.jobs) }, null, 1) };
  },
  himalayas: async () => {
    const j = (await (await get("https://himalayas.app/jobs/api?limit=3")).json()) as Record<string, unknown>;
    return { file: "himalayas.json", body: JSON.stringify(j, null, 1) };
  },
  jobicy: async () => {
    const j = (await (await get("https://jobicy.com/api/v2/remote-jobs?count=3")).json()) as Record<string, unknown>;
    return { file: "jobicy.json", body: JSON.stringify(j, null, 1) };
  },
  wwr: async () => {
    const x = await (await get("https://weworkremotely.com/remote-jobs.rss")).text();
    const items = x.split("<item>");
    return { file: "wwr.rss", body: `${items.slice(0, 4).join("<item>")}</channel></rss>\n` };
  },
  arbeitnow: async () => {
    const j = (await (await get("https://www.arbeitnow.com/api/job-board-api")).json()) as {
      data: unknown[];
      links: unknown;
      meta: unknown;
    };
    return {
      file: "arbeitnow.json",
      body: JSON.stringify({ data: trim(j.data), links: j.links, meta: j.meta }, null, 1),
    };
  },
  hn: async () => {
    const s = (await (
      await get("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=6")
    ).json()) as { hits: { title: string; objectID: string }[] };
    const story = s.hits.find((h) => /who is hiring/i.test(h.title))!;
    const item = (await (await get(`https://hn.algolia.com/api/v1/items/${story.objectID}`)).json()) as {
      children: unknown[];
    };
    return {
      file: "hn.json",
      body: JSON.stringify(
        { search: { hits: s.hits.slice(0, 6) }, item: { ...item, children: trim(item.children, 6) } },
        null,
        1,
      ),
    };
  },
  linkedin_guest: async () => {
    const html = await (
      await get(
        "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=data%20engineer&location=India&f_WT=2&start=0",
      )
    ).text();
    return { file: "linkedin_guest.html", body: html };
  },
};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const only = process.argv[2];
  for (const [name, rec] of Object.entries(recorders)) {
    if (only && name !== only) continue;
    try {
      const { file, body } = await rec();
      fs.writeFileSync(path.join(OUT, file), body);
      console.log(`✓ ${name} → ${file} (${body.length} bytes)`);
    } catch (e) {
      console.log(`✗ ${name}: ${(e as Error).message}`);
    }
  }
}

main();
