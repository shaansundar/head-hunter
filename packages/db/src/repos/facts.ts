import {
  type FactKind,
  type FactSource,
  factSubject,
  LOGISTICS_DEFAULTS,
  LOGISTICS_KEYS,
  newFactRef,
  parseFactBody,
} from "@hh/core";
import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { facts } from "../schema";

export type Fact = typeof facts.$inferSelect;

export interface NewFact {
  kind: FactKind;
  body: Record<string, unknown>;
  source: FactSource;
  sourceRef?: string | null;
  confidence?: number;
  verified?: boolean;
  provenance?: Record<string, unknown>;
  supersedesId?: string | null;
}

export async function createFact(f: NewFact): Promise<Fact> {
  const body = parseFactBody(f.kind, f.body) as Record<string, unknown>;
  const [row] = await getDb()
    .insert(facts)
    .values({
      ref: newFactRef(),
      kind: f.kind,
      subject: factSubject(f.kind, body),
      body,
      source: f.source,
      sourceRef: f.sourceRef ?? null,
      confidence: f.confidence ?? (f.source === "interview" || f.source === "user_edit" ? 1 : 0.8),
      verified: f.verified ?? (f.source === "interview" || f.source === "user_edit"),
      provenance: f.provenance ?? {},
      supersedesId: f.supersedesId ?? null,
    })
    .returning();
  await publish({ type: "fact.changed", id: row!.id });
  return row!;
}

export async function getFact(idOrRef: string): Promise<Fact | null> {
  const [row] = await getDb()
    .select()
    .from(facts)
    .where(or(eq(facts.id, idOrRef), eq(facts.ref, idOrRef)))
    .limit(1);
  return row ?? null;
}

/** Edits create a new fact that supersedes the old one (history is kept). The ref moves to the new row. */
export async function updateFact(
  idOrRef: string,
  patch: { body?: Record<string, unknown>; verified?: boolean },
  source: FactSource = "user_edit",
): Promise<Fact> {
  const old = await getFact(idOrRef);
  if (!old) throw new Error(`fact ${idOrRef} not found`);
  const body = parseFactBody(old.kind as FactKind, { ...old.body, ...(patch.body ?? {}) }) as Record<string, unknown>;
  return getDb().transaction(async (t) => {
    const oldRef = old.ref;
    await t
      .update(facts)
      .set({ status: "superseded", ref: `${oldRef}~${old.id.slice(-6)}` })
      .where(eq(facts.id, old.id));
    const [row] = await t
      .insert(facts)
      .values({
        ref: oldRef,
        kind: old.kind,
        subject: factSubject(old.kind as FactKind, body),
        body,
        source,
        sourceRef: old.sourceRef,
        confidence: 1,
        verified: patch.verified ?? true,
        provenance: { ...old.provenance, editedFrom: old.id },
        supersedesId: old.id,
      })
      .returning();
    await publish({ type: "fact.changed", id: row!.id });
    return row!;
  });
}

export async function setFactVerified(idOrRef: string, verified: boolean): Promise<void> {
  const f = await getFact(idOrRef);
  if (!f) throw new Error(`fact ${idOrRef} not found`);
  await getDb().update(facts).set({ verified, status: "active" }).where(eq(facts.id, f.id));
  await publish({ type: "fact.changed", id: f.id });
}

export async function rejectFact(idOrRef: string): Promise<void> {
  const f = await getFact(idOrRef);
  if (!f) throw new Error(`fact ${idOrRef} not found`);
  await getDb().update(facts).set({ status: "rejected", verified: false }).where(eq(facts.id, f.id));
  await publish({ type: "fact.changed", id: f.id });
}

export async function listFacts(
  q: { kinds?: FactKind[]; source?: string; verified?: boolean; search?: string; includeInactive?: boolean } = {},
): Promise<Fact[]> {
  return getDb()
    .select()
    .from(facts)
    .where(
      and(
        q.includeInactive ? undefined : eq(facts.status, "active"),
        q.kinds?.length ? inArray(facts.kind, q.kinds) : undefined,
        q.source ? eq(facts.source, q.source) : undefined,
        q.verified === undefined ? undefined : eq(facts.verified, q.verified),
        q.search
          ? or(ilike(facts.subject, `%${q.search}%`), sql`${facts.body}::text ilike ${`%${q.search}%`}`)
          : undefined,
      ),
    )
    .orderBy(asc(facts.kind), asc(facts.createdAt));
}

/** Upserts a key/value fact (logistics or preference): the newest active fact for a key wins. */
export async function setKeyValueFact(
  kind: "logistics" | "preference",
  key: string,
  value: unknown,
  source: FactSource,
  extra: { note?: string; provenance?: Record<string, unknown>; verified?: boolean } = {},
): Promise<Fact> {
  const existing = await getDb()
    .select()
    .from(facts)
    .where(and(eq(facts.kind, kind), eq(facts.status, "active"), sql`${facts.body}->>'key' = ${key}`));
  if (existing[0]) {
    return updateFact(
      existing[0].id,
      {
        body: { key, value, note: extra.note ?? null },
        ...(extra.verified === undefined ? {} : { verified: extra.verified }),
      },
      source,
    );
  }
  return createFact({
    kind,
    body: { key, value, note: extra.note ?? null },
    source,
    provenance: extra.provenance,
    verified: extra.verified,
  });
}

export async function keyValueMap(kind: "logistics" | "preference"): Promise<Record<string, unknown>> {
  const rows = await listFacts({ kinds: [kind] });
  const out: Record<string, unknown> = {};
  for (const r of rows) out[String(r.body.key)] = r.body.value;
  return out;
}

export interface MasterProfile {
  basics: {
    name: string | null;
    headline: string | null;
    email: string | null;
    phone: string | null;
    location: string | null;
    links: { label: string; url: string; ref: string }[];
  };
  summary: string | null;
  experiences: { fact: Fact; achievements: Fact[]; stories: Fact[] }[];
  skills: Record<string, { ref: string; name: string; proficiency?: number | null; years?: number | null }[]>;
  education: Fact[];
  certifications: Fact[];
  projects: Fact[];
  publications: Fact[];
  awards: Fact[];
  stories: Fact[];
  preferences: Record<string, unknown>;
  logistics: Record<string, unknown>;
  constraints: Fact[];
  completeness: { score: number; filled: number; total: number; missing: string[] };
}

function ym(s: unknown): string {
  return typeof s === "string" ? s : "";
}

/** The MasterProfile view assembled from active facts (SPEC §7.1). */
export async function buildMasterProfile(): Promise<MasterProfile> {
  const all = await listFacts();
  const by = (k: FactKind) => all.filter((f) => f.kind === k);
  const logistics = Object.fromEntries(by("logistics").map((f) => [String(f.body.key), f.body.value]));
  const preferences = Object.fromEntries(by("preference").map((f) => [String(f.body.key), f.body.value]));
  const experiences = by("experience")
    .sort((a, b) => {
      const ea = ym(a.body.end) || "9999";
      const eb = ym(b.body.end) || "9999";
      return eb.localeCompare(ea) || ym(b.body.start).localeCompare(ym(a.body.start));
    })
    .map((e) => ({
      fact: e,
      achievements: by("achievement").filter((a) => a.body.experienceRef === e.ref || a.body.experienceRef === e.id),
      stories: by("story").filter((s) => s.body.experienceRef === e.ref || s.body.experienceRef === e.id),
    }));
  const skills: MasterProfile["skills"] = {};
  for (const s of by("skill")) {
    const cat = String(s.body.category ?? "Other");
    (skills[cat] ??= []).push({
      ref: s.ref,
      name: String(s.body.name),
      proficiency: s.body.proficiency as number | null,
      years: s.body.years as number | null,
    });
  }
  const links = by("link").map((l) => ({ label: String(l.body.label), url: String(l.body.url), ref: l.ref }));
  const profile: MasterProfile = {
    basics: {
      name: (logistics.full_name as string) ?? null,
      headline: (preferences.headline as string) ?? null,
      email: (logistics.email as string) ?? null,
      phone: (logistics.phone as string) ?? null,
      location: (logistics.current_location as string) ?? null,
      links,
    },
    summary: (preferences.summary as string) ?? null,
    experiences,
    skills,
    education: by("education"),
    certifications: by("certification"),
    projects: by("project"),
    publications: by("publication"),
    awards: by("award"),
    stories: by("story"),
    preferences,
    logistics,
    constraints: by("constraint"),
    completeness: { score: 0, filled: 0, total: 0, missing: [] },
  };
  profile.completeness = profileCompleteness(profile);
  return profile;
}

/** Share of schema fields filled (target ≥ 90% after confirm-facts). */
export function profileCompleteness(p: MasterProfile) {
  const checks: [string, boolean][] = [
    ["name", !!p.basics.name],
    ["email", !!p.basics.email],
    ["phone", !!p.basics.phone],
    ["location", !!p.basics.location],
    ["headline", !!p.basics.headline],
    ["summary", !!p.summary],
    ["links", p.basics.links.length > 0],
    ["experience", p.experiences.length > 0],
    ["experience dates", p.experiences.length > 0 && p.experiences.every((e) => !!e.fact.body.start)],
    ["achievements per role", p.experiences.length > 0 && p.experiences.every((e) => e.achievements.length > 0)],
    ["skills (5+)", Object.values(p.skills).flat().length >= 5],
    ["education", p.education.length > 0],
  ];
  for (const k of [
    "current_ctc",
    "expected_ctc",
    "notice_period_days",
    "earliest_start_date",
    "work_authorization",
    "reason_for_change",
    "willing_to_relocate",
    "engagement_types",
  ]) {
    checks.push([`logistics: ${k}`, p.logistics[k] !== undefined && p.logistics[k] !== null && p.logistics[k] !== ""]);
  }
  const filled = checks.filter(([, ok]) => ok).length;
  return {
    score: Math.round((filled / checks.length) * 100),
    filled,
    total: checks.length,
    missing: checks.filter(([, ok]) => !ok).map(([k]) => k),
  };
}

/** Seeds default logistics answers (EEO "decline", work authorization...) as unverified inferred facts. */
export async function seedLogisticsDefaults(): Promise<number> {
  const existing = await keyValueMap("logistics");
  let n = 0;
  for (const key of LOGISTICS_KEYS) {
    if (existing[key] === undefined && LOGISTICS_DEFAULTS[key] !== undefined) {
      await createFact({
        kind: "logistics",
        body: { key, value: LOGISTICS_DEFAULTS[key], note: "default; confirm in the interview" },
        source: "inferred",
        verified: false,
        confidence: 0.5,
      });
      n++;
    }
  }
  return n;
}

/** Compact text summary of the profile for agent context blocks (stable ordering for caching). */
export function profileToContext(p: MasterProfile, opts: { includeLogistics?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`# Candidate: ${p.basics.name ?? "(name unknown)"}`);
  if (p.basics.headline) lines.push(`Headline: ${p.basics.headline}`);
  if (p.basics.location) lines.push(`Location: ${p.basics.location}`);
  if (p.summary) lines.push(`Summary: ${p.summary}`);
  lines.push("\n## Experience (fact refs in brackets)");
  for (const e of p.experiences) {
    const b = e.fact.body;
    lines.push(
      `- [${e.fact.ref}] ${b.title} @ ${b.org} (${b.start ?? "?"} – ${b.end ?? "present"})${b.location ? `, ${b.location}` : ""}`,
    );
    for (const a of e.achievements) lines.push(`  - [${a.ref}] ${a.body.text}`);
  }
  const skillLines = Object.entries(p.skills).map(
    ([cat, list]) => `- ${cat}: ${list.map((s) => `${s.name} [${s.ref}]${s.years ? ` ${s.years}y` : ""}`).join(", ")}`,
  );
  if (skillLines.length) lines.push("\n## Skills", ...skillLines);
  if (p.education.length) {
    lines.push("\n## Education");
    for (const e of p.education)
      lines.push(
        `- [${e.ref}] ${e.body.degree}${e.body.field ? `, ${e.body.field}` : ""}, ${e.body.institution} (${e.body.end ?? ""})`,
      );
  }
  for (const [title, list] of [
    ["Projects", p.projects],
    ["Certifications", p.certifications],
    ["Publications", p.publications],
    ["Awards", p.awards],
    ["Stories (STAR)", p.stories],
  ] as const) {
    if (list.length) {
      lines.push(`\n## ${title}`);
      for (const f of list) lines.push(`- [${f.ref}] ${f.subject}`);
    }
  }
  if (Object.keys(p.preferences).length) {
    lines.push("\n## Preferences");
    for (const [k, v] of Object.entries(p.preferences).sort()) lines.push(`- ${k}: ${JSON.stringify(v)}`);
  }
  if (p.constraints.length) {
    lines.push("\n## Constraints");
    for (const c of p.constraints) lines.push(`- ${c.body.text}`);
  }
  if (opts.includeLogistics) {
    lines.push("\n## Logistics");
    for (const [k, v] of Object.entries(p.logistics).sort()) lines.push(`- ${k}: ${JSON.stringify(v)}`);
  }
  return lines.join("\n");
}
