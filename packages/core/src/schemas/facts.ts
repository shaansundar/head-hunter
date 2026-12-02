import { z } from "zod";

/** Atomic, citable knowledge units (SPEC §7.1). */
export const FACT_KINDS = [
  "experience",
  "achievement",
  "skill",
  "education",
  "certification",
  "project",
  "publication",
  "award",
  "story",
  "preference",
  "logistics",
  "link",
  "constraint",
] as const;
export const FactKind = z.enum(FACT_KINDS);
export type FactKind = z.infer<typeof FactKind>;

export const FACT_SOURCES = ["resume", "interview", "linkedin", "github", "user_edit", "inferred"] as const;
export const FactSource = z.enum(FACT_SOURCES);
export type FactSource = z.infer<typeof FactSource>;

/** YYYY-MM or YYYY. */
const YearMonth = z.string().regex(/^\d{4}(-\d{2})?$/, "use YYYY or YYYY-MM");

export const ExperienceBody = z.object({
  title: z.string().min(1),
  org: z.string().min(1),
  location: z.string().nullish(),
  start: YearMonth.nullish(),
  end: YearMonth.nullish(), // null = present
  employmentType: z.string().nullish(),
  summary: z.string().nullish(),
  teamSize: z.number().nullish(),
  domain: z.string().nullish(),
  tools: z.array(z.string()).nullish(),
  wantMore: z.string().nullish(),
  wantLess: z.string().nullish(),
});

export const AchievementBody = z.object({
  text: z.string().min(1),
  experienceRef: z.string().nullish(),
  metric: z.object({ value: z.number(), unit: z.string(), what: z.string().nullish() }).nullish(),
  skills: z.array(z.string()).nullish(),
  scope: z.string().nullish(),
});

export const SkillBody = z.object({
  name: z.string().min(1),
  category: z.string().nullish(),
  proficiency: z.number().min(1).max(5).nullish(),
  years: z.number().nullish(),
  lastUsed: YearMonth.nullish(),
});

export const EducationBody = z.object({
  degree: z.string().min(1),
  field: z.string().nullish(),
  institution: z.string().min(1),
  start: YearMonth.nullish(),
  end: YearMonth.nullish(),
  grade: z.string().nullish(),
});

export const CertificationBody = z.object({
  name: z.string().min(1),
  issuer: z.string().nullish(),
  date: YearMonth.nullish(),
  expires: YearMonth.nullish(),
  url: z.string().nullish(),
});

export const ProjectBody = z.object({
  name: z.string().min(1),
  role: z.string().nullish(),
  description: z.string().nullish(),
  url: z.string().nullish(),
  tech: z.array(z.string()).nullish(),
  start: YearMonth.nullish(),
  end: YearMonth.nullish(),
});

export const PublicationBody = z.object({
  title: z.string().min(1),
  venue: z.string().nullish(),
  date: YearMonth.nullish(),
  url: z.string().nullish(),
});

export const AwardBody = z.object({
  title: z.string().min(1),
  issuer: z.string().nullish(),
  date: YearMonth.nullish(),
  description: z.string().nullish(),
});

export const StoryBody = z.object({
  title: z.string().min(1),
  situation: z.string(),
  task: z.string(),
  action: z.string(),
  result: z.string(),
  skills: z.array(z.string()).nullish(),
  experienceRef: z.string().nullish(),
});

export const KeyValueBody = z.object({
  key: z.string().min(1),
  value: z.unknown(),
  note: z.string().nullish(),
});

export const LinkBody = z.object({ label: z.string().min(1), url: z.string().min(1) });

export const ConstraintBody = z.object({
  text: z.string().min(1),
  type: z.enum(["blocklist_company", "dealbreaker", "industry_avoid", "other"]).default("other"),
  value: z.string().nullish(),
});

export const FACT_BODIES = {
  experience: ExperienceBody,
  achievement: AchievementBody,
  skill: SkillBody,
  education: EducationBody,
  certification: CertificationBody,
  project: ProjectBody,
  publication: PublicationBody,
  award: AwardBody,
  story: StoryBody,
  preference: KeyValueBody,
  logistics: KeyValueBody,
  link: LinkBody,
  constraint: ConstraintBody,
} satisfies Record<FactKind, z.ZodType>;

export type FactBody<K extends FactKind> = z.infer<(typeof FACT_BODIES)[K]>;

export function parseFactBody(kind: FactKind, body: unknown) {
  return FACT_BODIES[kind].parse(body);
}

/** Logistics keys reused on every form (SPEC §7.1, India and remote-abroad). */
export const LOGISTICS_KEYS = [
  "full_name",
  "email",
  "phone",
  "current_location",
  "current_ctc",
  "expected_ctc",
  "notice_period_days",
  "earliest_start_date",
  "willing_to_relocate",
  "reason_for_change",
  "work_authorization",
  "engagement_types",
  "timezone_overlap_hours",
  "salary_currency_by_region",
  "eeo_gender",
  "eeo_race_ethnicity",
  "eeo_veteran",
  "eeo_disability",
  "pronouns",
] as const;

export const LOGISTICS_DEFAULTS: Record<string, unknown> = {
  willing_to_relocate: false,
  work_authorization: "Indian citizen based in Bengaluru; no visa needed for remote or contractor work",
  engagement_types: ["full_time", "eor"],
  eeo_gender: "Decline to self-identify",
  eeo_race_ethnicity: "Decline to self-identify",
  eeo_veteran: "I am not a protected veteran",
  eeo_disability: "Decline to self-identify",
};

/** Short public reference used in RMD `fact=` attributes. */
export function newFactRef(): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let s = "f_";
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

/** Human-readable subject line for a fact. */
export function factSubject(kind: FactKind, body: Record<string, unknown>): string {
  const b = body as Record<string, string | undefined>;
  switch (kind) {
    case "experience":
      return `${b.title} @ ${b.org}`;
    case "achievement":
      return String(b.text).slice(0, 120);
    case "skill":
      return String(b.name);
    case "education":
      return `${b.degree}, ${b.institution}`;
    case "certification":
      return String(b.name);
    case "project":
    case "publication":
    case "award":
      return String(b.name ?? b.title);
    case "story":
      return String(b.title);
    case "preference":
    case "logistics":
      return String(b.key);
    case "link":
      return `${b.label}: ${b.url}`;
    case "constraint":
      return String(b.text);
  }
}
