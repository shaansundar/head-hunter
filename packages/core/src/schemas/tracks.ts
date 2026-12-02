import { z } from "zod";

/** Pivot-role hypothesis (SPEC §7.3). Uses arrays instead of records so it works as a strict tool schema. */
export const SENIORITIES = ["IC1", "IC2", "IC3", "IC4", "IC5", "IC6", "M1", "M2", "M3", "M4"] as const;
export const Seniority = z.enum(SENIORITIES);

export const TrackSearch = z.object({
  titles: z.array(z.string()),
  keywords: z.array(z.string()),
  exclude: z.array(z.string()),
  seniorityTerms: z.array(z.string()),
});
export type TrackSearch = z.infer<typeof TrackSearch>;

export const RoleHypothesis = z.object({
  title: z.string(),
  family: z.string(),
  seniority: Seniority,
  pivotDistance: z.enum(["lateral", "adjacent", "stretch"]),
  whyFit: z.string().describe("Narrative that cites fact refs like [f_abc123]"),
  transferableEvidence: z.array(z.string()).describe("Fact refs"),
  gaps: z.array(z.object({ skill: z.string(), severity: z.enum(["minor", "major"]), mitigation: z.string() })),
  marketSignal: z.object({
    postings30d: z.number(),
    regions: z.array(z.object({ region: z.string(), count: z.number() })),
    sampleTitles: z.array(z.string()),
  }),
  search: TrackSearch,
  compBand: z.object({ currency: z.string(), min: z.number(), max: z.number(), basis: z.string() }).nullable(),
  resumeAngle: z.string(),
});
export type RoleHypothesis = z.infer<typeof RoleHypothesis>;

export const TRACK_STATUSES = ["proposed", "active", "paused", "retired", "rejected"] as const;
export type TrackStatus = (typeof TRACK_STATUSES)[number];

// ---------------------------------------------------------------------------------------------------------------
// Track hygiene (ADR 008)

/** Words that say nothing about which role it is: seniority, filler, and the domain qualifiers every track shares. */
const GENERIC = new Set(
  "a an and or of for the in at with to by senior sr lead head principal junior jr remote web3 crypto ai".split(" "),
);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .split(/[^a-z0-9+#]+/)
    .filter((w) => w.length > 1)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** The role names in a title: the part before a qualifier (brackets, a spaced dash, a comma), split on "/". */
function roleNames(title: string): Set<string>[] {
  const head = title.split(/\s[–—-]\s|\(|,/)[0] ?? title;
  return head
    .split("/")
    .map((alt) => new Set(tokens(alt).filter((w) => !GENERIC.has(w))))
    .filter((set) => set.size > 0);
}

/**
 * Whether two track titles name the same role, however they are worded: "Lead Frontend Engineer, Web3 (DeFi)" and
 * "Lead / Head of Frontend – Web3 Trading" do; "AI Product Engineer" and "Product Manager" don't. Two titles match
 * when one of their role names is (nearly) contained in one of the other's, ignoring seniority and domain words.
 */
export function sameRole(a: string, b: string): boolean {
  for (const x of roleNames(a))
    for (const y of roleNames(b)) {
      const inter = [...x].filter((w) => y.has(w)).length;
      if (inter / Math.min(x.size, y.size) >= 0.75) return true;
    }
  return false;
}

/**
 * Track exclusions are matched against job titles; location and work mode are the location policy's job (SPEC §7.4),
 * and Bengaluru onsite or hybrid roles are valid. Drops exclusion keywords about place or work mode.
 */
const LOCATION_WORDS = /\b(on-?\s?site|in[- ]?office|office[- ]based|hybrid|relocat\w*|in[- ]person)\b/i;
export function cleanExclusions(list: string[]): string[] {
  return list.filter((k) => !LOCATION_WORDS.test(k));
}

export function cleanSearch<T extends TrackSearch | null | undefined>(s: T): T {
  return (s ? { ...s, exclude: cleanExclusions(s.exclude) } : s) as T;
}
