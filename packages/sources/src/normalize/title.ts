import { parseLocation } from "./geo";

/** Title normalization and seniority detection (SPEC §8.4). */
export type SeniorityLevel =
  | "intern"
  | "junior"
  | "mid"
  | "senior"
  | "staff"
  | "principal"
  | "lead"
  | "manager"
  | "director"
  | "vp"
  | "exec";

const SENIORITY: [RegExp, SeniorityLevel][] = [
  [/\b(intern|internship|praktikum|trainee|apprentice|werkstudent|working student)\b/, "intern"],
  [/\b(chief|cto|ceo|cfo|coo|cpo|c-level)\b/, "exec"],
  [/\b(vp|vice president|svp|evp)\b/, "vp"],
  [/\b(director|head of)\b/, "director"],
  [/\bprincipal\b/, "principal"],
  [/\bstaff\b/, "staff"],
  [/\b(senior|sr\.?|snr)\b/, "senior"],
  [/\b(lead|tech lead|team lead)\b/, "lead"],
  [/\b(manager|mgr)\b/, "manager"],
  [/\b(junior|jr\.?|graduate|entry[- ]level|associate)\b/, "junior"],
  [/\b(ii|iii|mid[- ]level|intermediate)\b/, "mid"],
];

export function detectSeniority(title: string, hint?: string | null): SeniorityLevel | null {
  const t = ` ${`${title} ${hint ?? ""}`.toLowerCase()} `;
  for (const [re, level] of SENIORITY) if (re.test(t)) return level;
  return null;
}

/** Numeric ladder used for seniority range checks (IC levels and management). */
export const LEVEL_RANK: Record<SeniorityLevel, number> = {
  intern: 0,
  junior: 1,
  mid: 2,
  senior: 3,
  lead: 3.5,
  staff: 4,
  manager: 4,
  principal: 5,
  director: 5.5,
  vp: 6.5,
  exec: 7.5,
};

/** Track seniority (IC1–IC6, M1–M4) on the same ladder. */
export function trackRank(seniority: string): number {
  const m = seniority.match(/^(IC|M)(\d)$/);
  if (!m) return 3;
  const n = Number(m[2]);
  return m[1] === "IC" ? n - 1 : n + 3;
}

const ABBREV: [RegExp, string][] = [
  [/\bsr\b\.?/g, "senior"],
  [/\bjr\b\.?/g, "junior"],
  [/\beng\b\.?/g, "engineer"],
  [/\bdev\b/g, "developer"],
  [/\bmgr\b/g, "manager"],
  [/\bpm\b/g, "product manager"],
  [/\bswe\b/g, "software engineer"],
  [/\bsre\b/g, "site reliability engineer"],
  [/\bml\b/g, "machine learning"],
  [/\bai\b/g, "ai"],
  [/\bqa\b/g, "quality assurance"],
  [/\bui\/ux\b/g, "ui ux"],
];

const NOISE =
  /\b(senior|sr|junior|jr|staff|principal|lead|ii|iii|iv|i|mid|level|remote|hybrid|onsite|on-site|contract|contractor|full[- ]time|part[- ]time|temporary|freelance|m\/w\/d|w\/m\/d|f\/m\/d|m\/f\/d|all genders|gn)\b/g;

function isPlaceOrWorkplace(part: string): boolean {
  const p = part.trim();
  if (!p) return true;
  if (
    /^(remote|hybrid|on-?site|onsite|anywhere|worldwide|global|emea|apac|amer|americas|latam|europe|eu|uk|us|usa|wfh)\b/i.test(
      p,
    )
  )
    return true;
  const loc = parseLocation(p);
  return !!(loc.city || loc.country) && p.split(/\s+/).length <= 4;
}

/** Lowercased title without seniority words, parentheticals, locations after separators, or gender tags. */
export function normalizeTitle(title: string): string {
  let t = title.toLowerCase().normalize("NFKC");
  t = t.replace(/\((?:m\/w\/d|w\/m\/d|f\/m\/d|m\/f\/d|all genders|gn|[^)]*remote[^)]*|[^)]*hybrid[^)]*)\)/g, " ");
  // Drop a trailing " - X" / " | X" / " @ X" only when X is a place or workplace word; team and specialty
  // suffixes ("Backend Engineer - Platform Security") stay, so different roles never merge.
  t = t
    .split(/\s[-–—|@,]\s|\s\|\s/)
    .filter((part, i) => i === 0 || !isPlaceOrWorkplace(part))
    .join(" ");
  for (const [re, rep] of ABBREV) t = t.replace(re, rep);
  t = t.replace(/\([^)]*\)/g, " ").replace(NOISE, " ");
  return t
    .replace(/[^\p{L}\p{N}+#.\s]/gu, " ")
    .replace(/(^|\s)\.+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCompany(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKC")
    .replace(
      /\b(inc|incorporated|llc|ltd|limited|gmbh|ag|sa|s\.a\.|bv|b\.v\.|plc|pvt|private|corp|corporation|co|company|se|oy|ab|as|kg|& co\.? kg|technologies|technology|labs|group|holdings)\b\.?/g,
      " ",
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
