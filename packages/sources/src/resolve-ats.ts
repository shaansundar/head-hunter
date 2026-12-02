import { CONNECTORS } from "./connectors/index";
import type { FetchLike } from "./types";

export interface AtsResolution {
  atsType: string;
  atsSlug: string;
  via: "careers_page" | "probe";
  careersUrl?: string | null;
}

/** ATS links and embeds that identify a company's board (SPEC §8.3). */
const PATTERNS: [string, RegExp][] = [
  ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i],
  ["greenhouse", /boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/i],
  ["lever", /jobs\.(?:eu\.)?lever\.co\/([a-z0-9_.-]+)/i],
  ["ashby", /jobs\.ashbyhq\.com\/([a-z0-9_.%-]+)/i],
  ["workday", /([a-z0-9-]+\.wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/],
  ["smartrecruiters", /(?:jobs|careers)\.smartrecruiters\.com\/([A-Za-z0-9_-]+)/],
  ["workable", /apply\.workable\.com\/([a-z0-9_-]+)/i],
  ["recruitee", /([a-z0-9-]+)\.recruitee\.com/i],
  ["personio", /([a-z0-9-]+)\.jobs\.personio\.(?:de|com)/i],
];

const IGNORE = new Set(["embed", "api", "www", "jobs", "careers", "v1", "j"]);

/** Finds ATS references in careers-page HTML. */
export function detectAtsInHtml(html: string): AtsResolution | null {
  for (const [type, re] of PATTERNS) {
    const m = html.match(re);
    if (!m) continue;
    const slug =
      type === "workday" ? `${m[1]!.toLowerCase()}/${m[2]}` : decodeURIComponent(m[1]!).replace(/[/?#].*$/, "");
    if (IGNORE.has(slug.toLowerCase())) continue;
    return { atsType: type, atsSlug: type === "workday" ? slug : slug.toLowerCase(), via: "careers_page" };
  }
  return null;
}

/** Slug candidates from a company name and domain: "Acme Corp" + acme.io → acme, acmecorp, acme-corp. */
export function slugCandidates(name: string, domain?: string | null): string[] {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim();
  const words = base.split(/\s+/).filter(Boolean);
  const stem = domain ? domain.replace(/^www\./, "").split(".")[0] : null;
  const noSuffix = words.filter(
    (w) => !["inc", "ltd", "llc", "gmbh", "corp", "technologies", "labs", "hq", "co"].includes(w),
  );
  return [
    ...new Set(
      [stem, noSuffix.join(""), noSuffix.join("-"), words.join(""), words.join("-"), noSuffix[0]].filter(
        (s): s is string => !!s && s.length > 1,
      ),
    ),
  ];
}

/**
 * resolve_ats: parse the careers page for ATS links first (cheap and exact), then probe each ATS's public API with
 * slug candidates. Returns null when nothing is found.
 */
export async function resolveAts(
  company: { name: string; domain?: string | null; careersUrl?: string | null },
  fetchImpl: FetchLike,
): Promise<AtsResolution | null> {
  const pages = [
    company.careersUrl,
    company.domain ? `https://${company.domain}/careers` : null,
    company.domain ? `https://${company.domain}/jobs` : null,
  ].filter(Boolean) as string[];
  for (const url of pages) {
    try {
      const res = await fetchImpl(url, { redirect: "follow" });
      if (!res.ok) continue;
      const html = await res.text();
      const hit = detectAtsInHtml(`${res.url} ${html}`);
      if (hit) return { ...hit, careersUrl: url };
    } catch {}
  }
  const order = ["greenhouse", "lever", "ashby", "workable", "recruitee", "smartrecruiters", "personio"];
  for (const slug of slugCandidates(company.name, company.domain)) {
    for (const type of order) {
      const c = CONNECTORS[type];
      if (c?.probe && (await c.probe(slug, fetchImpl))) return { atsType: type, atsSlug: slug, via: "probe" };
    }
    if (await CONNECTORS.lever!.probe!(slug, fetchImpl, { region: "eu" }))
      return { atsType: "lever", atsSlug: slug, via: "probe" };
  }
  return null;
}
