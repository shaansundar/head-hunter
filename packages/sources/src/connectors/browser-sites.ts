import * as cheerio from "cheerio";
import { decodeEntities, stripHtml } from "../html";
import type { JobSourceDef, RawPosting, SourceContext } from "../types";

interface Card {
  id: string;
  url: string;
  title: string;
  company: string;
  location: string | null;
  description?: string | null;
  postedAt?: string | null;
  salary?: string | null;
}

/** JobPosting objects from JSON-LD (most job sites embed them for search engines). */
export function jsonLdJobs(html: string, base: string): Card[] {
  const $ = cheerio.load(html);
  const out: Card[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    let j: unknown;
    try {
      j = JSON.parse($(el).text());
    } catch {
      return;
    }
    const items = (Array.isArray(j) ? j : [j]).flatMap((x) => {
      const o = x as Record<string, unknown>;
      if (o["@type"] === "ItemList")
        return ((o.itemListElement as Record<string, unknown>[]) ?? []).map(
          (i) => (i.item ?? i) as Record<string, unknown>,
        );
      if (Array.isArray(o["@graph"])) return o["@graph"] as Record<string, unknown>[];
      return [o];
    });
    for (const o of items) {
      if (o["@type"] !== "JobPosting") continue;
      const org = o.hiringOrganization as { name?: string } | undefined;
      const loc = (Array.isArray(o.jobLocation) ? o.jobLocation[0] : o.jobLocation) as
        | { address?: { addressLocality?: string; addressRegion?: string } }
        | undefined;
      const url = String(o.url ?? o.sameAs ?? "");
      out.push({
        id: String((o.identifier as { value?: string } | undefined)?.value ?? url),
        url: url ? new URL(url, base).toString() : base,
        title: decodeEntities(String(o.title ?? "")),
        company: decodeEntities(org?.name ?? ""),
        location:
          [loc?.address?.addressLocality, loc?.address?.addressRegion].filter(Boolean).join(", ") ||
          (o.jobLocationType === "TELECOMMUTE" ? "Remote" : null),
        description: o.description ? stripHtml(String(o.description)) : null,
        postedAt: o.datePosted ? String(o.datePosted) : null,
      });
    }
  });
  return out.filter((c) => c.title && c.company);
}

/** Card markup per site (as rendered for a logged-in user); JSON-LD wins when present. */
export function parseSiteCards(site: "naukri" | "instahyre" | "cutshort", html: string, base: string): Card[] {
  const ld = jsonLdJobs(html, base);
  if (ld.length) return ld;
  const $ = cheerio.load(html);
  const out: Card[] = [];
  const abs = (h: string | undefined) => (h ? new URL(h, base).toString() : "");
  if (site === "naukri") {
    $("[data-job-id], .srp-jobtuple-wrapper, article.jobTuple").each((_, el) => {
      const c = $(el);
      const a = c.find("a.title, a[title]").first();
      const url = abs(a.attr("href"));
      out.push({
        id: c.attr("data-job-id") ?? url,
        url,
        title: a.text().trim() || (a.attr("title") ?? ""),
        company: c.find(".comp-name, a.subTitle, .companyInfo a").first().text().trim(),
        location: c.find(".locWdth, .loc-wrap, .location").first().text().trim() || null,
        salary: c.find(".sal-wrap, .salary").first().text().trim() || null,
        postedAt: c.find(".job-post-day, .postedDate").first().text().trim() || null,
      });
    });
  } else if (site === "cutshort") {
    $('a[href^="/job/"]').each((_, el) => {
      const a = $(el);
      const card = a.closest("[class*=card], li, article, div");
      out.push({
        id: a.attr("href")!,
        url: abs(a.attr("href")),
        title: a.find("h2, h3").first().text().trim() || a.text().trim(),
        company: card.find("[class*=company], h4, p").first().text().trim(),
        location: card.find("[class*=location]").first().text().trim() || null,
      });
    });
  } else {
    $("[class*=opportunity], [class*=job-card], .employer-job").each((_, el) => {
      const c = $(el);
      const a = c.find('a[href*="/job-"], a[href*="/jobs/"]').first();
      out.push({
        id: a.attr("href") ?? c.attr("id") ?? "",
        url: abs(a.attr("href")),
        title: c.find("[class*=designation], [class*=title], h3").first().text().trim() || a.text().trim(),
        company: c.find("[class*=company], [class*=employer-name], h4").first().text().trim(),
        location: c.find("[class*=location]").first().text().trim() || null,
      });
    });
  }
  const seen = new Set<string>();
  return out.filter((c) => c.title && c.company && c.url && !seen.has(c.id) && seen.add(c.id));
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

function searchUrls(site: "naukri" | "instahyre" | "cutshort", ctx: SourceContext): string[] {
  const keywords = ((ctx.config.keywords as string[] | undefined) ?? []).slice(0, 3);
  return keywords.map((k) =>
    site === "naukri"
      ? `https://www.naukri.com/${slug(k)}-jobs-in-bangalore`
      : site === "cutshort"
        ? `https://cutshort.io/jobs/${slug(k)}-jobs-in-bangalore-bengaluru`
        : `https://www.instahyre.com/search-jobs/?designation=${encodeURIComponent(k)}&location=Bangalore`,
  );
}

function browserSite(site: "naukri" | "instahyre" | "cutshort", label: string): JobSourceDef {
  return {
    type: site,
    label,
    kind: "search",
    cadenceMinutes: 720,
    browser: true,
    async *sweep(ctx) {
      if (!ctx.render) throw new Error(`${label} is a logged-in browser source: it runs on the browser queue`);
      let n = 0;
      for (const url of searchUrls(site, ctx)) {
        const html = await ctx.render(url);
        for (const c of parseSiteCards(site, html, url)) {
          if (ctx.limit && n >= ctx.limit) return;
          n++;
          yield {
            externalId: c.id,
            url: c.url,
            title: c.title,
            company: c.company,
            locations: c.location ? [c.location] : ["Bengaluru"],
            descriptionText: c.description ?? null,
            salaryText: c.salary ?? null,
            applyUrl: c.url,
            raw: c,
          } satisfies RawPosting;
        }
      }
    },
  };
}

/** Indian job sites (SPEC §8.2): logged-in, browser-rendered, human-paced. */
export const naukri = browserSite("naukri", "Naukri");
export const instahyre = browserSite("instahyre", "Instahyre");
export const cutshort = browserSite("cutshort", "Cutshort");
