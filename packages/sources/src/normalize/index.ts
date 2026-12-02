import { createHash } from "node:crypto";
import { htmlToMarkdown } from "../html";
import type { RawPosting } from "../types";
import { isBengaluru, type ParsedLocation, parseLocation } from "./geo";
import { parseRemoteScope, type RemoteScope } from "./remote-scope";
import { parseSalary, type Salary } from "./salary";
import { detectSeniority, normalizeCompany, normalizeTitle, type SeniorityLevel } from "./title";

export * from "./geo";
export * from "./remote-scope";
export * from "./salary";
export * from "./title";

export type Workplace = "onsite" | "hybrid" | "remote" | "unknown";

export interface NormalizedPosting {
  title: string;
  titleNorm: string;
  company: string;
  companyNorm: string;
  companyDomain: string | null;
  locations: Omit<ParsedLocation, "remote">[];
  workplace: Workplace;
  remoteScope: RemoteScope | null;
  descriptionMd: string;
  salary: Salary | null;
  seniority: SeniorityLevel | null;
  employmentType: string | null;
  postedAt: Date | null;
  applyUrl: string | null;
  url: string | null;
  atsType: string | null;
  atsJobId: string | null;
  inBengaluru: boolean;
}

const HYBRID = /\bhybrid\b/i;
const REMOTE = /\b(remote|work from home|wfh|anywhere|distributed|telecommute)\b/i;
const ONSITE = /\b(on[- ]?site|in[- ]office|office[- ]based)\b/i;

/** Workplace type from the source's flags, location strings, title and the start of the description. */
export function detectWorkplace(raw: RawPosting, locs: ParsedLocation[], description: string): Workplace {
  if (raw.workplaceHint) return raw.workplaceHint;
  const head = `${raw.title} ${raw.locations.join(" ")} ${raw.remoteHint ?? ""}`;
  if (HYBRID.test(head)) return "hybrid";
  if (raw.remote === true || locs.some((l) => l.remote) || REMOTE.test(head)) return "remote";
  if (ONSITE.test(head)) return "onsite";
  const intro = description.slice(0, 1500);
  if (HYBRID.test(intro)) return "hybrid";
  if (/\b(fully remote|100% remote|remote[- ]first|remote position|this is a remote)\b/i.test(intro)) return "remote";
  if (raw.remote === false) return locs.some((l) => l.city || l.country) ? "onsite" : "unknown";
  return locs.some((l) => l.city) ? "onsite" : "unknown";
}

export function normalizeRaw(raw: RawPosting): NormalizedPosting {
  const descriptionMd = raw.descriptionHtml ? htmlToMarkdown(raw.descriptionHtml) : (raw.descriptionText ?? "").trim();
  const parsed = raw.locations.filter((l) => l?.trim()).map(parseLocation);
  const workplace = detectWorkplace(raw, parsed, descriptionMd);
  const scopeHints = [raw.remoteHint, ...parsed.filter((l) => l.remote).map((l) => l.raw)];
  if (workplace === "remote" && !scopeHints.some(Boolean)) {
    // Fall back to location strings for "remote" roles that only name a country ("United States").
    scopeHints.push(...raw.locations);
  }
  const remoteScope = workplace === "remote" ? parseRemoteScope(...scopeHints) : null;
  const salary = raw.salary ?? parseSalary(raw.salaryText);
  return {
    title: raw.title.trim().replace(/\s+/g, " "),
    titleNorm: normalizeTitle(raw.title),
    company: raw.company.trim(),
    companyNorm: normalizeCompany(raw.company),
    companyDomain: raw.companyDomain?.toLowerCase().replace(/^www\./, "") ?? null,
    locations: parsed.map(({ raw: r, city, country, region }) => ({ raw: r, city, country, region })),
    workplace,
    remoteScope,
    descriptionMd,
    salary: salary && (salary.min !== null || salary.max !== null) ? salary : null,
    seniority: detectSeniority(raw.title, raw.seniorityHint),
    employmentType: raw.employmentType ?? null,
    postedAt: raw.postedAt && !Number.isNaN(raw.postedAt.getTime()) ? raw.postedAt : null,
    applyUrl: raw.applyUrl ?? raw.url,
    url: raw.url,
    atsType: raw.atsType ?? null,
    atsJobId: raw.atsJobId ?? null,
    inBengaluru: parsed.some((l) => l.city === "Bengaluru") || raw.locations.some(isBengaluru),
  };
}

/** Location key: remote scope for remote roles, primary city/country otherwise. */
export function locationKey(n: NormalizedPosting): string {
  if (n.workplace === "remote") {
    const s = n.remoteScope;
    if (!s) return "remote";
    return `remote:${s.kind}:${[...s.countries].sort().join(",")}:${[...s.regions].sort().join(",")}`;
  }
  const p = n.locations[0];
  return p ? `${p.city ?? ""}|${p.country ?? ""}`.toLowerCase() : "unknown";
}

/**
 * fingerprint = hash(company, normalized title, seniority level, primary location or remote scope) (SPEC §8.4).
 * The seniority level keeps "Senior X" and "X" apart while "Sr. X" and "Senior X" still merge.
 */
export function fingerprint(n: NormalizedPosting, companyKey?: string | null): string {
  return createHash("sha1")
    .update(`${companyKey ?? n.companyNorm}::${n.titleNorm}::${n.seniority ?? "-"}::${locationKey(n)}`)
    .digest("hex");
}
