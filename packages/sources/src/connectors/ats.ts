import { XMLParser } from "fast-xml-parser";
import { decodeEntities } from "../html";
import { getJson, getText, probeJson } from "../http";
import type { JobSourceDef, RawPosting, SourceContext } from "../types";

const date = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d =
    typeof v === "number"
      ? new Date(v > 1e12 ? v : v * 1000)
      : new Date(String(v).replace(" UTC", "Z").replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d;
};

function limited<T>(items: T[], ctx: SourceContext): T[] {
  return ctx.limit ? items.slice(0, ctx.limit) : items;
}

// ---------- Greenhouse ----------
interface GhJob {
  id: number;
  title: string;
  updated_at?: string;
  first_published?: string;
  location?: { name?: string };
  absolute_url: string;
  content?: string;
  offices?: { name?: string; location?: string }[];
}
export const greenhouse: JobSourceDef = {
  type: "greenhouse",
  label: "Greenhouse",
  kind: "ats",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const company = String(ctx.config.companyName ?? ctx.key);
    const j = await getJson<{ jobs: GhJob[] }>(
      ctx.fetch,
      `https://boards-api.greenhouse.io/v1/boards/${ctx.key}/jobs?content=true`,
    );
    for (const job of limited(j.jobs, ctx)) {
      const locs = [job.location?.name, ...(job.offices ?? []).map((o) => o.location || o.name)].filter(
        Boolean,
      ) as string[];
      yield {
        externalId: String(job.id),
        url: job.absolute_url,
        title: job.title,
        company,
        locations: [...new Set(locs)],
        descriptionHtml: job.content ? decodeEntities(job.content) : null,
        postedAt: date(job.first_published ?? job.updated_at),
        applyUrl: job.absolute_url,
        atsType: "greenhouse",
        atsSlug: ctx.key,
        atsJobId: String(job.id),
        raw: job,
      } satisfies RawPosting;
    }
  },
  probe: (slug, f) =>
    probeJson(f, `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`, (j) =>
      Array.isArray((j as { jobs?: unknown }).jobs),
    ),
};

// ---------- Lever (US and EU) ----------
interface LeverJob {
  id: string;
  text: string;
  categories?: { location?: string; allLocations?: string[]; commitment?: string; team?: string };
  workplaceType?: string;
  hostedUrl: string;
  applyUrl?: string;
  createdAt?: number;
  description?: string;
  descriptionPlain?: string;
  lists?: { text: string; content: string }[];
  additional?: string;
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string } | null;
  country?: string;
}
const leverHost = (cfg: Record<string, unknown>) =>
  cfg.region === "eu" ? "https://api.eu.lever.co" : "https://api.lever.co";
export const lever: JobSourceDef = {
  type: "lever",
  label: "Lever",
  kind: "ats",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const company = String(ctx.config.companyName ?? ctx.key);
    const jobs = await getJson<LeverJob[]>(ctx.fetch, `${leverHost(ctx.config)}/v0/postings/${ctx.key}?mode=json`);
    for (const job of limited(jobs, ctx)) {
      const lists = (job.lists ?? []).map((l) => `<h3>${l.text}</h3><ul>${l.content}</ul>`).join("");
      const wt = (job.workplaceType ?? "").toLowerCase();
      yield {
        externalId: job.id,
        url: job.hostedUrl,
        title: job.text,
        company,
        locations: job.categories?.allLocations?.length
          ? job.categories.allLocations
          : [job.categories?.location ?? ""].filter(Boolean),
        workplaceHint:
          wt === "remote"
            ? "remote"
            : wt === "hybrid"
              ? "hybrid"
              : wt === "onsite" || wt === "on-site"
                ? "onsite"
                : null,
        descriptionHtml: `${job.description ?? ""}${lists}${job.additional ?? ""}` || null,
        descriptionText: job.descriptionPlain ?? null,
        postedAt: date(job.createdAt),
        salary: job.salaryRange
          ? {
              min: job.salaryRange.min ?? null,
              max: job.salaryRange.max ?? null,
              currency: job.salaryRange.currency ?? null,
              period: job.salaryRange.interval?.includes("hour") ? "hour" : "year",
            }
          : null,
        employmentType: job.categories?.commitment ?? null,
        applyUrl: job.applyUrl ?? job.hostedUrl,
        atsType: "lever",
        atsSlug: ctx.key,
        atsJobId: job.id,
        raw: job,
      } satisfies RawPosting;
    }
  },
  probe: async (slug, f, cfg) =>
    probeJson(f, `${leverHost(cfg ?? {})}/v0/postings/${slug}?mode=json&limit=1`, (j) => Array.isArray(j)),
};

// ---------- Ashby ----------
interface AshbyJob {
  id: string;
  title: string;
  location?: string;
  secondaryLocations?: { location: string }[];
  isRemote?: boolean;
  workplaceType?: string;
  employmentType?: string;
  descriptionHtml?: string;
  descriptionPlain?: string;
  publishedAt?: string;
  jobUrl: string;
  applyUrl?: string;
  compensation?: {
    summaryComponents?: {
      compensationType: string;
      interval: string;
      currencyCode: string | null;
      minValue: number | null;
      maxValue: number | null;
    }[];
  };
}
export const ashby: JobSourceDef = {
  type: "ashby",
  label: "Ashby",
  kind: "ats",
  cadenceMinutes: 360,
  async *sweep(ctx) {
    const company = String(ctx.config.companyName ?? ctx.key);
    const j = await getJson<{ jobs: AshbyJob[] }>(
      ctx.fetch,
      `https://api.ashbyhq.com/posting-api/job-board/${ctx.key}?includeCompensation=true`,
    );
    for (const job of limited(j.jobs, ctx)) {
      const sal = job.compensation?.summaryComponents?.find((c) => c.compensationType === "Salary");
      const wt = (job.workplaceType ?? "").toLowerCase();
      yield {
        externalId: job.id,
        url: job.jobUrl,
        title: job.title.trim(),
        company,
        locations: [job.location, ...(job.secondaryLocations ?? []).map((s) => s.location)].filter(Boolean) as string[],
        remote: job.isRemote ?? null,
        workplaceHint: wt === "remote" ? "remote" : wt === "hybrid" ? "hybrid" : wt === "onsite" ? "onsite" : null,
        descriptionHtml: job.descriptionHtml ?? null,
        descriptionText: job.descriptionPlain ?? null,
        postedAt: date(job.publishedAt),
        salary: sal
          ? {
              min: sal.minValue,
              max: sal.maxValue,
              currency: sal.currencyCode,
              period: sal.interval.includes("HOUR") ? "hour" : sal.interval.includes("MONTH") ? "month" : "year",
            }
          : null,
        employmentType: job.employmentType ?? null,
        applyUrl: job.applyUrl ?? job.jobUrl,
        atsType: "ashby",
        atsSlug: ctx.key,
        atsJobId: job.id,
        raw: job,
      } satisfies RawPosting;
    }
  },
  probe: (slug, f) =>
    probeJson(f, `https://api.ashbyhq.com/posting-api/job-board/${slug}`, (j) =>
      Array.isArray((j as { jobs?: unknown }).jobs),
    ),
};

// ---------- SmartRecruiters ----------
interface SrItem {
  id: string;
  name: string;
  location?: {
    city?: string;
    region?: string;
    country?: string;
    remote?: boolean;
    hybrid?: boolean;
    fullLocation?: string;
  };
  releasedDate?: string;
  company?: { name?: string };
  typeOfEmployment?: { label?: string };
  experienceLevel?: { label?: string };
}
export const smartrecruiters: JobSourceDef = {
  type: "smartrecruiters",
  label: "SmartRecruiters",
  kind: "ats",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const base = `https://api.smartrecruiters.com/v1/companies/${ctx.key}/postings`;
    const list = await getJson<{ content: SrItem[] }>(ctx.fetch, `${base}?limit=100`);
    for (const it of limited(list.content, ctx)) {
      let detail: { jobAd?: { sections?: Record<string, { text?: string }> }; applyUrl?: string; postingUrl?: string } =
        {};
      try {
        detail = await getJson(ctx.fetch, `${base}/${it.id}`);
      } catch {}
      const sections = detail.jobAd?.sections ?? {};
      const html = ["jobDescription", "qualifications", "additionalInformation"]
        .map((k) => sections[k]?.text ?? "")
        .join("");
      yield {
        externalId: it.id,
        url: detail.postingUrl ?? null,
        title: it.name,
        company: it.company?.name ?? String(ctx.config.companyName ?? ctx.key),
        locations: [
          it.location?.fullLocation ?? [it.location?.city, it.location?.country].filter(Boolean).join(", "),
        ].filter(Boolean),
        remote: it.location?.remote ?? null,
        workplaceHint: it.location?.remote
          ? "remote"
          : it.location?.hybrid
            ? "hybrid"
            : it.location?.city
              ? "onsite"
              : null,
        descriptionHtml: html || null,
        postedAt: date(it.releasedDate),
        employmentType: it.typeOfEmployment?.label ?? null,
        seniorityHint: it.experienceLevel?.label ?? null,
        applyUrl: detail.applyUrl ?? detail.postingUrl ?? null,
        atsType: "smartrecruiters",
        atsSlug: ctx.key,
        atsJobId: it.id,
        raw: { item: it, detail },
      } satisfies RawPosting;
    }
  },
  probe: (slug, f) =>
    probeJson(
      f,
      `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=1`,
      (j) => ((j as { totalFound?: number }).totalFound ?? 0) > 0,
    ),
};

// ---------- Workable (public widget API) ----------
interface WkJob {
  title: string;
  shortcode: string;
  employment_type?: string;
  telecommuting?: boolean;
  url: string;
  application_url?: string;
  published_on?: string;
  created_at?: string;
  country?: string;
  city?: string;
  locations?: { country?: string; city?: string; region?: string }[];
  description?: string;
}
export const workable: JobSourceDef = {
  type: "workable",
  label: "Workable",
  kind: "ats",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const j = await getJson<{ name: string; jobs: WkJob[] }>(
      ctx.fetch,
      `https://apply.workable.com/api/v1/widget/accounts/${ctx.key}?details=true`,
    );
    for (const job of limited(j.jobs ?? [], ctx)) {
      const locs = (job.locations?.length ? job.locations : [{ city: job.city, country: job.country }]).map((l) =>
        [l.city, l.region, l.country].filter(Boolean).join(", "),
      );
      yield {
        externalId: job.shortcode,
        url: job.url,
        title: job.title,
        company: j.name || String(ctx.config.companyName ?? ctx.key),
        locations: locs.filter(Boolean),
        remote: job.telecommuting ?? null,
        descriptionHtml: job.description ?? null,
        postedAt: date(job.published_on ?? job.created_at),
        employmentType: job.employment_type ?? null,
        applyUrl: job.application_url ?? job.url,
        atsType: "workable",
        atsSlug: ctx.key,
        atsJobId: job.shortcode,
        raw: job,
      } satisfies RawPosting;
    }
  },
  probe: (slug, f) =>
    probeJson(
      f,
      `https://apply.workable.com/api/v1/widget/accounts/${slug}`,
      (j) => ((j as { jobs?: unknown[] }).jobs?.length ?? 0) > 0,
    ),
};

// ---------- Recruitee ----------
interface RcOffer {
  id: number;
  title: string;
  location?: string;
  city?: string;
  country?: string;
  remote?: boolean;
  hybrid?: boolean;
  on_site?: boolean;
  careers_url: string;
  careers_apply_url?: string;
  created_at?: string;
  published_at?: string;
  employment_type_code?: string;
  description?: string;
  requirements?: string;
  salary?: { min: number | null; max: number | null; period: string | null; currency: string | null };
  company_name?: string;
}
export const recruitee: JobSourceDef = {
  type: "recruitee",
  label: "Recruitee",
  kind: "ats",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const j = await getJson<{ offers: RcOffer[] }>(ctx.fetch, `https://${ctx.key}.recruitee.com/api/offers/`);
    for (const o of limited(j.offers, ctx)) {
      yield {
        externalId: String(o.id),
        url: o.careers_url,
        title: o.title,
        company: o.company_name ?? String(ctx.config.companyName ?? ctx.key),
        locations: [o.location ?? [o.city, o.country].filter(Boolean).join(", ")].filter(Boolean),
        remote: o.remote ?? null,
        workplaceHint: o.remote ? "remote" : o.hybrid ? "hybrid" : o.on_site ? "onsite" : null,
        descriptionHtml: `${o.description ?? ""}${o.requirements ?? ""}` || null,
        postedAt: date(o.published_at ?? o.created_at),
        salary:
          o.salary && (o.salary.min || o.salary.max)
            ? {
                ...o.salary,
                period: o.salary.period === "month" ? "month" : o.salary.period === "hour" ? "hour" : "year",
              }
            : null,
        employmentType: o.employment_type_code ?? null,
        applyUrl: o.careers_apply_url ?? o.careers_url,
        atsType: "recruitee",
        atsSlug: ctx.key,
        atsJobId: String(o.id),
        raw: o,
      } satisfies RawPosting;
    }
  },
  probe: (slug, f) =>
    probeJson(f, `https://${slug}.recruitee.com/api/offers/`, (j) => Array.isArray((j as { offers?: unknown }).offers)),
};

// ---------- Personio (XML feed) ----------
export const personio: JobSourceDef = {
  type: "personio",
  label: "Personio",
  kind: "ats",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const xml = await getText(ctx.fetch, `https://${ctx.key}.jobs.personio.de/xml`);
    const parsed = new XMLParser({
      ignoreAttributes: true,
      isArray: (n) => ["position", "office", "jobDescription"].includes(n),
    }).parse(xml) as {
      "workzag-jobs"?: { position?: Record<string, any>[] };
    };
    for (const p of limited(parsed["workzag-jobs"]?.position ?? [], ctx)) {
      const offices = [p.office, ...(p.additionalOffices?.office ?? [])].flat().filter(Boolean).map(String);
      const descs = (p.jobDescriptions?.jobDescription ?? []) as { name?: string; value?: string }[];
      yield {
        externalId: String(p.id),
        url: `https://${ctx.key}.jobs.personio.de/job/${p.id}`,
        title: String(p.name),
        company: String(ctx.config.companyName ?? p.subcompany ?? ctx.key),
        locations: offices,
        descriptionHtml: descs.map((d) => `<h3>${d.name ?? ""}</h3>${d.value ?? ""}`).join("") || null,
        postedAt: date(p.createdAt),
        employmentType: [p.employmentType, p.schedule].filter(Boolean).join(", ") || null,
        seniorityHint: p.seniority ? String(p.seniority) : null,
        applyUrl: `https://${ctx.key}.jobs.personio.de/job/${p.id}#apply`,
        atsType: "personio",
        atsSlug: ctx.key,
        atsJobId: String(p.id),
        raw: p,
      } satisfies RawPosting;
    }
  },
  probe: async (slug, f) => {
    try {
      const r = await f(`https://${slug}.jobs.personio.de/xml`);
      return r.ok && (await r.text()).includes("<workzag-jobs");
    } catch {
      return false;
    }
  },
};

// ---------- Workday CXS ----------
interface WdItem {
  title: string;
  externalPath: string;
  locationsText?: string;
  postedOn?: string;
  bulletFields?: string[];
}
/** key = "{tenant}.wd{n}/{site}", e.g. "nvidia.wd5/NVIDIAExternalCareerSite". */
export function parseWorkdayKey(key: string): { tenant: string; host: string; site: string } {
  const [hostPart, site] = key.split("/");
  const tenant = hostPart!.split(".")[0]!;
  return { tenant, host: `https://${hostPart}.myworkdayjobs.com`, site: site ?? "External" };
}
export const workday: JobSourceDef = {
  type: "workday",
  label: "Workday",
  kind: "ats",
  cadenceMinutes: 720,
  async *sweep(ctx) {
    const { tenant, host, site } = parseWorkdayKey(ctx.key);
    const base = `${host}/wday/cxs/${tenant}/${site}`;
    const f = ctx.curl ?? ctx.fetch;
    const searchText = String(ctx.config.searchText ?? "");
    const pageSize = 20;
    const max = ctx.limit ?? Number(ctx.config.maxJobs ?? 100);
    let offset = 0;
    let yielded = 0;
    while (yielded < max) {
      const page = await getJson<{ jobPostings: WdItem[]; total: number }>(f, `${base}/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appliedFacets: {}, limit: pageSize, offset, searchText }),
      });
      for (const it of page.jobPostings ?? []) {
        if (yielded >= max) break;
        let detail: {
          jobPostingInfo?: {
            id?: string;
            jobDescription?: string;
            location?: string;
            additionalLocations?: string[];
            startDate?: string;
            timeType?: string;
            remoteType?: string;
            externalUrl?: string;
            jobReqId?: string;
          };
        } = {};
        try {
          detail = await getJson(f, `${base}${it.externalPath}`);
        } catch {}
        const info = detail.jobPostingInfo ?? {};
        const remoteType = (info.remoteType ?? "").toLowerCase();
        yield {
          externalId: info.jobReqId ?? it.externalPath,
          url: info.externalUrl ?? `${host}/${site}${it.externalPath}`,
          title: it.title,
          company: String(ctx.config.companyName ?? tenant),
          locations: [info.location ?? it.locationsText ?? "", ...(info.additionalLocations ?? [])].filter(Boolean),
          workplaceHint: remoteType.includes("remote")
            ? "remote"
            : remoteType.includes("hybrid") || remoteType.includes("flex")
              ? "hybrid"
              : remoteType.includes("site") || remoteType.includes("office")
                ? "onsite"
                : null,
          descriptionHtml: info.jobDescription ?? null,
          postedAt: date(info.startDate),
          employmentType: info.timeType ?? null,
          applyUrl: info.externalUrl ?? `${host}/${site}${it.externalPath}`,
          atsType: "workday",
          atsSlug: ctx.key,
          atsJobId: info.jobReqId ?? it.externalPath,
          raw: { item: it, detail: info },
        } satisfies RawPosting;
        yielded++;
      }
      offset += pageSize;
      if (!page.jobPostings?.length || offset >= (page.total ?? 0)) break;
    }
  },
};
