/** What a connector yields: the source's view of one posting, before normalization. */
export interface RawPosting {
  externalId: string;
  url: string | null;
  title: string;
  company: string;
  companyDomain?: string | null;
  /** Raw location strings as the source shows them. */
  locations: string[];
  /** The source's own remote flag, when it has one. */
  remote?: boolean | null;
  workplaceHint?: "onsite" | "hybrid" | "remote" | null;
  /** Free-text remote eligibility from the source ("USA Only", "Europe, EMEA", "Worldwide"...). */
  remoteHint?: string | null;
  descriptionHtml?: string | null;
  descriptionText?: string | null;
  postedAt?: Date | null;
  salary?: { min: number | null; max: number | null; currency: string | null; period: string | null } | null;
  salaryText?: string | null;
  employmentType?: string | null;
  seniorityHint?: string | null;
  applyUrl?: string | null;
  /** Set for ATS-native sightings (best apply URL); greenhouse | lever | ashby | ... */
  atsType?: string | null;
  atsSlug?: string | null;
  atsJobId?: string | null;
  tags?: string[];
  raw: unknown;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SourceContext {
  fetch: FetchLike;
  /** curl-based transport for sites that block Node's fetch (Workday). Falls back to `fetch` when absent. */
  curl?: FetchLike;
  /** Instance key: company slug for ATS sources, track id for search sources, "default" for boards. */
  key: string;
  config: Record<string, unknown>;
  /** Max postings to yield (tests, probing). */
  limit?: number;
  /** Browser sources: renders a URL in the owner's logged-in Chrome and returns the HTML (browser queue only). */
  render?: (url: string) => Promise<string>;
  signal?: AbortSignal;
}

export interface JobSourceDef {
  type: string;
  label: string;
  kind: "ats" | "board" | "search" | "community";
  /** Default sweep cadence (SPEC §8.2). */
  cadenceMinutes: number;
  /** Logged-in browser sources run through the browser runtime (Phase 8), not here. */
  browser?: boolean;
  sweep(ctx: SourceContext): AsyncIterable<RawPosting>;
  /** For ATS sources: does this slug exist and have a public job board? */
  probe?(slug: string, fetch: FetchLike, config?: Record<string, unknown>): Promise<boolean>;
}

export interface SourceHealth {
  status: "ok" | "failing" | "paused" | "unknown";
  consecutiveFailures: number;
  lastError: string | null;
  lastSuccessAt: string | null;
  lastCount: number;
}
