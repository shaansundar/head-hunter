import { COUNTRIES, COUNTRY_REGION, type Region } from "./geo";

/**
 * Remote eligibility parsed from phrases like "Remote (EMEA)", "Anywhere", "US only", "IST overlap" (SPEC §8.4).
 * - worldwide: open to any country (India included)
 * - countries: explicitly limited to countries; `includesIndia` tells whether India is one of them
 * - regions: limited to regions (EMEA, Europe, Americas, APAC...); ambiguous for India unless APAC/Asia
 * - timezone: limited by timezone/overlap
 * - unspecified: remote with no stated limits
 */
export interface RemoteScope {
  kind: "worldwide" | "countries" | "regions" | "timezone" | "unspecified";
  countries: string[];
  regions: string[];
  includesIndia: boolean | null;
  /** True only for explicit country restrictions that leave India out (the hard filter). */
  excludesIndia: boolean;
  raw: string;
}

const WORLDWIDE =
  /\b(anywhere|worldwide|world wide|global(ly)?|any (country|location|timezone)|fully distributed|work from anywhere|all countries)\b/;
const INDIA_TZ = /\b(ist|india standard time|utc ?\+ ?5:?30|gmt ?\+ ?5:?30|asia(n)? time ?zones?|apac time ?zones?)\b/;
const REGION_WORDS: [RegExp, string][] = [
  [/\bemea\b/, "EMEA"],
  [/\beurope(an)?\b|\beu\b|\beea\b/, "Europe"],
  [/\bamericas?\b|\bnorth america\b|\bnam\b|\bnoram\b/, "Americas"],
  [/\blatam\b|\blatin america\b|\bsouth america\b/, "LATAM"],
  [/\bapac\b|\basia[- ]pacific\b/, "APAC"],
  [/\basia\b/, "Asia"],
  [/\bmiddle east\b|\bmena\b|\bgcc\b/, "Middle East"],
  [/\bsoutheast asia\b|\bsea\b/, "SEA"],
  [/\bcet\b|\bcest\b|\beuropean time ?zones?\b/, "Europe"],
];
const ONLY =
  /\b(only|must (be|reside|live)|based in|residents? of|located in|eligible to work in|authori[sz]ed to work in|within)\b/;

export function parseRemoteScope(...hints: (string | null | undefined)[]): RemoteScope {
  const raw = hints.filter(Boolean).join(" | ");
  const t = ` ${raw
    .toLowerCase()
    .replace(/[()[\],;:/|-]/g, " ")
    .replace(/\s+/g, " ")} `;
  if (!raw.trim())
    return { kind: "unspecified", countries: [], regions: [], includesIndia: null, excludesIndia: false, raw };
  if (WORLDWIDE.test(t) || /\bindia\b/.test(t) || INDIA_TZ.test(t)) {
    const india = /\bindia\b/.test(t) || INDIA_TZ.test(t);
    return {
      kind: WORLDWIDE.test(t)
        ? "worldwide"
        : india && INDIA_TZ.test(t) && !/\bindia\b/.test(t)
          ? "timezone"
          : "countries",
      countries: india ? ["IN"] : [],
      regions: [],
      includesIndia: true,
      excludesIndia: false,
      raw,
    };
  }
  const countries = new Set<string>();
  for (const [name, code] of Object.entries(COUNTRIES)) {
    if (name.length <= 2) {
      if (name === "us" || name === "uk") {
        if (new RegExp(`\\b${name}\\b`).test(t)) countries.add(code);
      }
      continue;
    }
    if (new RegExp(`\\b${name.replace(/\./g, "\\.")}\\b`).test(t)) countries.add(code);
  }
  const regions = new Set<string>();
  for (const [re, name] of REGION_WORDS) if (re.test(t)) regions.add(name);
  if (/\bapac\b|\basia\b/.test(t)) {
    return {
      kind: "regions",
      countries: [...countries],
      regions: [...regions],
      includesIndia: true,
      excludesIndia: false,
      raw,
    };
  }
  if (countries.size > 0 && regions.size === 0) {
    const includesIndia = countries.has("IN");
    const explicit = ONLY.test(t) || countries.size <= 3;
    return {
      kind: "countries",
      countries: [...countries],
      regions: [],
      includesIndia,
      excludesIndia: !includesIndia && explicit,
      raw,
    };
  }
  if (regions.size > 0 && ONLY.test(t)) {
    // An explicit region restriction ("Europe Only", "must be based in LATAM") that leaves India out.
    return {
      kind: "regions",
      countries: [...countries],
      regions: [...regions],
      includesIndia: false,
      excludesIndia: true,
      raw,
    };
  }
  if (regions.size > 0) {
    // Region-limited remote (EMEA, Europe, Americas): ambiguous for India → the scorer decides (eligibility unclear).
    return {
      kind: "regions",
      countries: [...countries],
      regions: [...regions],
      includesIndia: null,
      excludesIndia: false,
      raw,
    };
  }
  if (/\b(utc|gmt|est|pst|cst|edt|pdt|time ?zone|overlap|hours)\b/.test(t)) {
    return { kind: "timezone", countries: [], regions: [], includesIndia: null, excludesIndia: false, raw };
  }
  return { kind: "unspecified", countries: [], regions: [], includesIndia: null, excludesIndia: false, raw };
}

/** Region of the employer from countries in a scope (for the preferred-region boost). */
export function regionsOfCountries(codes: string[]): Region[] {
  return [...new Set(codes.map((c) => COUNTRY_REGION[c]).filter(Boolean) as Region[])];
}
