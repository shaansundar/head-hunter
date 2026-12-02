import type { LocationPolicy } from "@hh/core";
import { isBengaluru } from "./normalize/geo";
import type { NormalizedPosting } from "./normalize/index";
import { annualUsd } from "./normalize/salary";
import { LEVEL_RANK, trackRank } from "./normalize/title";

/** Filter input: the posting fields the hard filters look at (from job_postings or a fresh normalization). */
export interface FilterPosting {
  title: string;
  titleNorm: string;
  descriptionMd: string;
  workplace: NormalizedPosting["workplace"];
  locations: { raw: string; city: string | null; country: string | null; region: string | null }[];
  remoteScope: NormalizedPosting["remoteScope"];
  salary: NormalizedPosting["salary"];
  seniority: string | null;
  postedAt: Date | null;
  firstSeenAt?: Date | null;
  closed: boolean;
}

export interface GlobalFilterContext {
  policy: LocationPolicy;
  companyBlocklisted: boolean;
  /** Applications to this company in the last 30 days. */
  recentApplicationsToCompany: number;
  /** Languages the candidate works in (lowercase). Default: english. */
  languages: string[];
  /** Annual floors in USD equivalents by market; null = no floor (O3 unanswered). */
  compFloorUsd: { india: number | null; remote: number | null };
  now: Date;
  maxAgeDays?: number;
}

export interface TrackFilterContext {
  exclude: string[];
  seniority: string;
}

export type FilterReason =
  | "blocklisted"
  | "company_cap"
  | "stale"
  | "location"
  | "remote_scope"
  | "language"
  | "excluded_keyword"
  | "seniority"
  | "comp";

export interface FilterResult {
  passed: boolean;
  reasons: FilterReason[];
  eligibility: "eligible" | "ineligible" | "unclear";
  details: Record<string, string>;
}

const LANGUAGES = [
  "german",
  "french",
  "spanish",
  "dutch",
  "italian",
  "portuguese",
  "polish",
  "swedish",
  "norwegian",
  "danish",
  "finnish",
  "japanese",
  "mandarin",
  "chinese",
  "korean",
  "arabic",
  "hebrew",
  "turkish",
  "czech",
  "greek",
  "russian",
  "hindi",
  "kannada",
  "tamil",
  "telugu",
  "malayalam",
  "marathi",
  "bengali",
];
const LANG_DE: Record<string, string> = { deutsch: "german", französisch: "french", englisch: "english" };

/** Detects hard language requirements ("fluent German required", "German (C1)", "native French"). */
export function requiredLanguages(text: string): string[] {
  const t = text.toLowerCase();
  const found = new Set<string>();
  for (const l of LANGUAGES) {
    const pats = [
      new RegExp(`\\b(fluent|fluency|native|proficient|business[- ]level|professional)\\b[^.\\n]{0,30}\\b${l}\\b`),
      new RegExp(`\\b${l}\\b[^.\\n]{0,20}\\b(c1|c2|b2|fluent|native|mandatory|required|is a must|essential)\\b`),
      new RegExp(`\\b(must|need to|required to)\\b[^.\\n]{0,25}\\bspeak\\b[^.\\n]{0,15}\\b${l}\\b`),
    ];
    if (pats.some((p) => p.test(t))) found.add(l);
  }
  for (const [de, en] of Object.entries(LANG_DE)) {
    if (new RegExp(`\\b(fließend|verhandlungssicher|sehr gute)\\b[^.\\n]{0,30}\\b${de}`).test(t) && en !== "english")
      found.add(en);
  }
  // A description written in German almost always requires German.
  if ((t.match(/\b(und|wir|sie|für|mit|der|die|das|ihre)\b/g) ?? []).length > 25) found.add("german");
  return [...found];
}

function olderThanDays(p: FilterPosting, days: number, now: Date) {
  const d = p.postedAt ?? p.firstSeenAt ?? null;
  return d ? (now.getTime() - d.getTime()) / 86_400_000 > days : false;
}

/**
 * Global hard filters, in SPEC §8.5 order: blocklist, company cap, stale, location policy, country-restricted
 * remote, language, salary floor. Ambiguous cases pass with eligibility "unclear".
 */
export function globalFilters(p: FilterPosting, ctx: GlobalFilterContext): FilterResult {
  const reasons: FilterReason[] = [];
  const details: Record<string, string> = {};
  let eligibility: FilterResult["eligibility"] = "eligible";

  if (ctx.companyBlocklisted) {
    reasons.push("blocklisted");
    details.blocklisted = "company is on the blocklist";
  }
  if (ctx.recentApplicationsToCompany >= 2) {
    reasons.push("company_cap");
    details.company_cap = `${ctx.recentApplicationsToCompany} applications to this company in 30 days`;
  }
  if (p.closed || olderThanDays(p, ctx.maxAgeDays ?? 30, ctx.now)) {
    reasons.push("stale");
    details.stale = p.closed ? "posting is closed" : "posted more than 30 days ago";
  }

  const allowed = ctx.policy.onsite_or_hybrid.allowed_metros.map((m) => m.toLowerCase());
  if (p.workplace === "onsite" || p.workplace === "hybrid") {
    const inAllowed = p.locations.some(
      (l) =>
        (l.city && allowed.includes(l.city.toLowerCase())) || (allowed.includes("bengaluru") && isBengaluru(l.raw)),
    );
    if (!inAllowed) {
      reasons.push("location");
      details.location = `${p.workplace} in ${p.locations.map((l) => l.raw).join("; ") || "an unknown place"} (allowed: ${ctx.policy.onsite_or_hybrid.allowed_metros.join(", ")})`;
    }
  } else if (p.workplace === "remote") {
    const s = p.remoteScope;
    if (s?.excludesIndia) {
      reasons.push("remote_scope");
      details.remote_scope = `remote limited to ${s.countries.join(", ")} (excludes India): "${s.raw.slice(0, 80)}"`;
    } else if (!s || s.includesIndia === null) {
      eligibility = "unclear";
      details.remote_scope = s ? `remote scope ${s.kind}: "${s.raw.slice(0, 80)}"` : "remote scope not stated";
    }
  } else {
    // unknown workplace: let the scorer read the description
    eligibility = "unclear";
    details.workplace = "workplace type not stated";
  }

  const langs = requiredLanguages(`${p.title}\n${p.descriptionMd}`).filter((l) => !ctx.languages.includes(l));
  if (langs.length) {
    reasons.push("language");
    details.language = `requires ${langs.join(", ")}`;
  }

  const usd = annualUsd(p.salary, "max");
  const india = p.locations.some((l) => l.country === "IN") && p.workplace !== "remote";
  const floor = india ? ctx.compFloorUsd.india : ctx.compFloorUsd.remote;
  if (usd !== null && floor !== null && usd < floor) {
    reasons.push("comp");
    details.comp = `top of range ≈ $${Math.round(usd).toLocaleString()}/yr is below the floor ≈ $${Math.round(floor).toLocaleString()}`;
  }
  const passed = reasons.length === 0;
  return { passed, reasons, eligibility: passed ? eligibility : "ineligible", details };
}

/** Per-track filters: exclusion keywords and seniority range (±1.5 levels around the track). */
export function trackFilters(p: FilterPosting, t: TrackFilterContext): FilterResult {
  const reasons: FilterReason[] = [];
  const details: Record<string, string> = {};
  const title = p.title.toLowerCase();
  const hit = t.exclude
    .map((e) => e.toLowerCase().trim())
    .filter((e) => e && new RegExp(`\\b${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(title));
  if (hit.length) {
    reasons.push("excluded_keyword");
    details.excluded_keyword = `title contains ${hit.join(", ")}`;
  }
  if (p.seniority && p.seniority in LEVEL_RANK) {
    const diff = LEVEL_RANK[p.seniority as keyof typeof LEVEL_RANK] - trackRank(t.seniority);
    if (diff < -1.5 || diff > 1.5) {
      reasons.push("seniority");
      details.seniority = `${p.seniority} vs track ${t.seniority}`;
    }
  }
  return { passed: reasons.length === 0, reasons, eligibility: reasons.length ? "ineligible" : "eligible", details };
}
