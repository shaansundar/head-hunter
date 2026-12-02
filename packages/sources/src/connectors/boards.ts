import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import { decodeEntities, stripHtml } from "../html";
import { getJson, getText } from "../http";
import type { JobSourceDef, RawPosting, SourceContext } from "../types";

const date = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = typeof v === "number" ? new Date(v > 1e12 ? v : v * 1000) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};
const lim = <T>(a: T[], ctx: SourceContext) => (ctx.limit ? a.slice(0, ctx.limit) : a);

// ---------- RemoteOK (attribution required: link back to the posting) ----------
export const remoteok: JobSourceDef = {
  type: "remoteok",
  label: "Remote OK",
  kind: "board",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const items = await getJson<Record<string, any>[]>(ctx.fetch, "https://remoteok.com/api");
    for (const j of lim(
      items.filter((x) => x.id && x.position),
      ctx,
    )) {
      yield {
        externalId: String(j.id),
        url: j.url,
        title: String(j.position),
        company: String(j.company),
        locations: j.location ? [String(j.location)] : [],
        remote: true,
        remoteHint: j.location ? String(j.location) : null,
        descriptionHtml: j.description ?? null,
        postedAt: date(j.epoch ?? j.date),
        salary:
          j.salary_min || j.salary_max
            ? { min: j.salary_min || null, max: j.salary_max || null, currency: "USD", period: "year" }
            : null,
        applyUrl: j.apply_url ?? j.url,
        tags: j.tags ?? [],
        raw: j,
      } satisfies RawPosting;
    }
  },
};

// ---------- Remotive (rate limit: a few requests a day) ----------
export const remotive: JobSourceDef = {
  type: "remotive",
  label: "Remotive",
  kind: "board",
  cadenceMinutes: 480,
  async *sweep(ctx) {
    const q = ctx.config.search ? `&search=${encodeURIComponent(String(ctx.config.search))}` : "";
    const j = await getJson<{ jobs: Record<string, any>[] }>(
      ctx.fetch,
      `https://remotive.com/api/remote-jobs?limit=${ctx.limit ?? 200}${q}`,
    );
    for (const x of lim(j.jobs, ctx)) {
      yield {
        externalId: String(x.id),
        url: x.url,
        title: String(x.title),
        company: String(x.company_name).trim(),
        locations: [],
        remote: true,
        remoteHint: x.candidate_required_location ?? null,
        descriptionHtml: x.description ?? null,
        postedAt: date(x.publication_date ? `${x.publication_date}Z` : null),
        salaryText: x.salary || null,
        employmentType: x.job_type ?? null,
        applyUrl: x.url,
        tags: x.tags ?? [],
        raw: x,
      } satisfies RawPosting;
    }
  },
};

// ---------- Himalayas ----------
export const himalayas: JobSourceDef = {
  type: "himalayas",
  label: "Himalayas",
  kind: "board",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const pages = Number(ctx.config.pages ?? 3);
    for (let p = 0; p < pages; p++) {
      const j = await getJson<{ jobs: Record<string, any>[] }>(
        ctx.fetch,
        `https://himalayas.app/jobs/api?limit=20&offset=${p * 20}`,
      );
      for (const x of lim(j.jobs ?? [], ctx)) {
        const restr: string[] = x.locationRestrictions ?? [];
        yield {
          externalId: String(x.guid ?? x.applicationLink),
          url: x.guid ?? x.applicationLink,
          title: String(x.title),
          company: String(x.companyName),
          locations: [],
          remote: true,
          remoteHint: restr.length ? `${restr.join(", ")} only` : "Worldwide",
          descriptionHtml: x.description ?? x.excerpt ?? null,
          postedAt: date(x.pubDate),
          salary:
            x.minSalary || x.maxSalary
              ? { min: x.minSalary ?? null, max: x.maxSalary ?? null, currency: x.currency ?? "USD", period: "year" }
              : null,
          employmentType: x.employmentType ?? null,
          seniorityHint: (x.seniority ?? []).join(" "),
          applyUrl: x.applicationLink ?? x.guid,
          raw: x,
        } satisfies RawPosting;
      }
      if (ctx.limit || !(j.jobs ?? []).length) break;
    }
  },
};

// ---------- Jobicy ----------
export const jobicy: JobSourceDef = {
  type: "jobicy",
  label: "Jobicy",
  kind: "board",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const geo = ctx.config.geo ? `&geo=${encodeURIComponent(String(ctx.config.geo))}` : "";
    const j = await getJson<{ jobs: Record<string, any>[] }>(
      ctx.fetch,
      `https://jobicy.com/api/v2/remote-jobs?count=${ctx.limit ?? 50}${geo}`,
    );
    for (const x of lim(j.jobs ?? [], ctx)) {
      yield {
        externalId: String(x.id),
        url: x.url,
        title: decodeEntities(String(x.jobTitle)),
        company: String(x.companyName),
        locations: [],
        remote: true,
        remoteHint: x.jobGeo ?? null,
        descriptionHtml: x.jobDescription ?? x.jobExcerpt ?? null,
        postedAt: date(x.pubDate),
        salary:
          x.annualSalaryMin || x.annualSalaryMax
            ? {
                min: x.annualSalaryMin ?? null,
                max: x.annualSalaryMax ?? null,
                currency: x.salaryCurrency ?? "USD",
                period: "year",
              }
            : null,
        employmentType: (x.jobType ?? []).join(", ") || null,
        seniorityHint: x.jobLevel ?? null,
        applyUrl: x.url,
        raw: x,
      } satisfies RawPosting;
    }
  },
};

// ---------- We Work Remotely (RSS) ----------
export const wwr: JobSourceDef = {
  type: "wwr",
  label: "We Work Remotely",
  kind: "board",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const xml = await getText(ctx.fetch, String(ctx.config.feed ?? "https://weworkremotely.com/remote-jobs.rss"));
    const doc = new XMLParser({ ignoreAttributes: true, isArray: (n) => n === "item" }).parse(xml) as {
      rss?: { channel?: { item?: Record<string, any>[] } };
    };
    for (const it of lim(doc.rss?.channel?.item ?? [], ctx)) {
      const full = String(it.title ?? "");
      const idx = full.indexOf(":");
      const company = idx > 0 ? full.slice(0, idx).trim() : "Unknown";
      const title = idx > 0 ? full.slice(idx + 1).trim() : full;
      yield {
        externalId: String(it.guid ?? it.link),
        url: String(it.link),
        title,
        company,
        locations: [it.country, it.state].filter((x) => x && String(x).trim()).map(String),
        remote: true,
        remoteHint: it.region ? String(it.region) : null,
        descriptionHtml: it.description ? String(it.description) : null,
        postedAt: date(it.pubDate),
        employmentType: it.type ? String(it.type) : null,
        applyUrl: String(it.link),
        raw: it,
      } satisfies RawPosting;
    }
  },
};

// ---------- Arbeitnow ----------
export const arbeitnow: JobSourceDef = {
  type: "arbeitnow",
  label: "Arbeitnow",
  kind: "board",
  cadenceMinutes: 480,
  async *sweep(ctx) {
    const j = await getJson<{ data: Record<string, any>[] }>(ctx.fetch, "https://www.arbeitnow.com/api/job-board-api");
    for (const x of lim(j.data ?? [], ctx)) {
      yield {
        externalId: String(x.slug),
        url: x.url,
        title: String(x.title),
        company: String(x.company_name),
        locations: x.location ? [String(x.location)] : [],
        remote: x.remote ?? null,
        descriptionHtml: x.description ?? null,
        postedAt: date(x.created_at),
        employmentType: (x.job_types ?? []).join(", ") || null,
        applyUrl: x.url,
        tags: x.tags ?? [],
        raw: x,
      } satisfies RawPosting;
    }
  },
};

// ---------- Hacker News "Who is hiring?" (Algolia) ----------
/** First line of a HN hiring comment: "Company | Role | Location | REMOTE | ...". */
export function parseHnComment(html: string): {
  company: string;
  title: string;
  locations: string[];
  remoteHint: string | null;
  remote: boolean | null;
  salaryText: string | null;
} | null {
  const text = decodeEntities(html.replace(/<p>/g, "\n").replace(/<[^>]+>/g, ""));
  const first = text.split("\n")[0]?.trim() ?? "";
  const parts = first
    .split("|")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  const company = parts[0]!;
  const NOISE =
    /^(remote|onsite|on-site|hybrid|full[- ]time|part[- ]time|contract(or)?|interns?(hip)?|visa|equity|\$|€|£)/i;
  const roleIdx = parts.findIndex(
    (p, i) =>
      i > 0 &&
      /(engineer|developer|scientist|manager|designer|lead|analyst|architect|head|director|sre|devops|founding|product|marketing|sales|ops|recruit|writer|researcher|consultant|specialist)/i.test(
        p,
      ),
  );
  const fallback = parts.findIndex((p, i) => i > 0 && !NOISE.test(p) && !/[$€£₹]\s?\d/.test(p));
  const ti = roleIdx > 0 ? roleIdx : fallback;
  if (ti <= 0) return null;
  const title = parts[ti]!;
  const rest = parts.filter((_, i) => i !== 0 && i !== ti);
  const remotePart = rest.find((p) => /remote/i.test(p)) ?? null;
  const onsite = rest.some((p) => /\bonsite|on-site\b/i.test(p));
  const salaryText = rest.find((p) => /[$€£₹]\s?\d|\d+\s?k\b/i.test(p)) ?? null;
  const locations = rest.filter(
    (p) =>
      p !== remotePart &&
      p !== salaryText &&
      !NOISE.test(p) &&
      !/full[- ]time|part[- ]time|contract|visa|equity|interns?hip/i.test(p) &&
      p.length < 60,
  );
  return {
    company,
    title,
    locations,
    remoteHint: remotePart,
    remote: remotePart ? true : onsite ? false : null,
    salaryText,
  };
}
export const hn: JobSourceDef = {
  type: "hn",
  label: "HN Who is hiring",
  kind: "community",
  cadenceMinutes: 1440,
  async *sweep(ctx) {
    const s = await getJson<{ hits: { title: string; objectID: string }[] }>(
      ctx.fetch,
      "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=6",
    );
    const story = s.hits.find((h) => /who is hiring/i.test(h.title));
    if (!story) return;
    const item = await getJson<{ children: { id: number; text: string | null; created_at: string }[] }>(
      ctx.fetch,
      `https://hn.algolia.com/api/v1/items/${story.objectID}`,
    );
    for (const c of lim(
      (item.children ?? []).filter((c) => c.text),
      ctx,
    )) {
      const p = parseHnComment(c.text!);
      if (!p) continue;
      yield {
        externalId: String(c.id),
        url: `https://news.ycombinator.com/item?id=${c.id}`,
        title: p.title,
        company: p.company,
        locations: p.locations,
        remote: p.remote,
        remoteHint: p.remoteHint,
        descriptionHtml: c.text,
        postedAt: date(c.created_at),
        salaryText: p.salaryText,
        applyUrl: `https://news.ycombinator.com/item?id=${c.id}`,
        raw: { id: c.id, created_at: c.created_at, text: stripHtml(c.text).slice(0, 4000) },
      } satisfies RawPosting;
    }
  },
};

// ---------- LinkedIn guest jobs search (no account; human pace) ----------
/** Parses the guest search HTML (list of job cards). */
export function parseLinkedinGuest(
  html: string,
): { id: string; title: string; company: string; location: string; url: string; postedAt: string | null }[] {
  const $ = cheerio.load(html);
  const out: { id: string; title: string; company: string; location: string; url: string; postedAt: string | null }[] =
    [];
  $("li").each((_, li) => {
    const el = $(li);
    const urn = el.find("[data-entity-urn]").attr("data-entity-urn") ?? "";
    const id = urn.split(":").pop() ?? "";
    const title = el.find(".base-search-card__title").text().trim();
    const company = el.find(".base-search-card__subtitle").text().trim();
    const location = el.find(".job-search-card__location").text().trim();
    const url = (el.find("a.base-card__full-link").attr("href") ?? "").split("?")[0] ?? "";
    const postedAt = el.find("time").attr("datetime") ?? null;
    if (id && title) out.push({ id, title, company, location, url, postedAt });
  });
  return out;
}
export const linkedinGuest: JobSourceDef = {
  type: "linkedin_guest",
  label: "LinkedIn (guest search)",
  kind: "search",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const keywords = (ctx.config.keywords as string[] | undefined) ?? [];
    const locations = (ctx.config.locations as string[] | undefined) ?? ["India"];
    const remoteOnly = ctx.config.remote !== false;
    let n = 0;
    for (const kw of keywords.slice(0, 3)) {
      for (const loc of locations.slice(0, 2)) {
        const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(kw)}&location=${encodeURIComponent(loc)}${remoteOnly ? "&f_WT=2" : ""}&f_TPR=r604800&start=0`;
        const html = await getText(ctx.fetch, url);
        for (const c of parseLinkedinGuest(html)) {
          if (ctx.limit && n >= ctx.limit) return;
          n++;
          yield {
            externalId: c.id,
            url: c.url,
            title: c.title,
            company: c.company,
            locations: [c.location],
            remote: remoteOnly ? true : null,
            remoteHint: remoteOnly ? c.location : null,
            postedAt: date(c.postedAt),
            applyUrl: c.url,
            raw: c,
          } satisfies RawPosting;
        }
        // human pace between guest requests
        await new Promise((r) => setTimeout(r, Number(ctx.config.delayMs ?? 4000)));
      }
    }
  },
};
