import type { FormQuestion, FormQuestionType, StandardField } from "@hh/core";
import { getJson, getText } from "./http";
import type { FetchLike } from "./types";

/** Where a posting's application form lives, from its apply URL (or ATS fields). */
export function formLocator(p: {
  atsType?: string | null;
  atsJobId?: string | null;
  applyUrl?: string | null;
  url?: string | null;
  atsSlug?: string | null;
}): { ats: "greenhouse" | "lever" | "ashby"; slug: string; jobId: string } | null {
  const urls = [p.applyUrl, p.url].filter(Boolean) as string[];
  for (const u of urls) {
    let m = u.match(/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/([^/?#]+)\/jobs\/(\d+)/);
    if (m) return { ats: "greenhouse", slug: m[1]!, jobId: m[2]! };
    m = u.match(/[?&]gh_jid=(\d+)/);
    if (m && p.atsType === "greenhouse" && p.atsSlug) return { ats: "greenhouse", slug: p.atsSlug, jobId: m[1]! };
    m = u.match(/jobs\.(?:eu\.)?lever\.co\/([^/?#]+)\/([0-9a-f-]{36})/);
    if (m) return { ats: "lever", slug: m[1]!, jobId: m[2]! };
    m = u.match(/jobs\.ashbyhq\.com\/([^/?#]+)\/([0-9a-f-]{36})/);
    if (m) return { ats: "ashby", slug: decodeURIComponent(m[1]!), jobId: m[2]! };
  }
  if (p.atsType && p.atsSlug && p.atsJobId && ["greenhouse", "lever", "ashby"].includes(p.atsType)) {
    return { ats: p.atsType as "greenhouse" | "lever" | "ashby", slug: p.atsSlug, jobId: p.atsJobId };
  }
  return null;
}

const STD_BY_LABEL: [RegExp, StandardField][] = [
  [/^first name/i, "first_name"],
  [/^last name|^surname|family name/i, "last_name"],
  [/^(full |legal )?name$/i, "full_name"],
  [/preferred name|name you.d prefer/i, "preferred_name"],
  [/^e-?mail/i, "email"],
  [/^phone|mobile number/i, "phone"],
  [/^resume|^cv\b|resume\/cv/i, "resume"],
  [/^cover letter/i, "cover_letter"],
  [/linkedin/i, "linkedin"],
  [/github/i, "github"],
  [/website|portfolio|personal (site|url)/i, "website"],
  [/^(current )?(location|city)$/i, "location"],
  [/current (company|employer)/i, "current_company"],
  [/current (title|role|position)/i, "current_title"],
  [/pronouns/i, "pronouns"],
];

function standardFor(label: string, key = ""): StandardField | null {
  const byKey: Record<string, StandardField> = {
    first_name: "first_name",
    last_name: "last_name",
    email: "email",
    phone: "phone",
    resume: "resume",
    cover_letter: "cover_letter",
    name: "full_name",
    org: "current_company",
    location: "location",
    pronouns: "pronouns",
    "urls[LinkedIn]": "linkedin",
    "urls[GitHub]": "github",
    "urls[Portfolio]": "website",
    "urls[Other]": "website",
    _systemfield_name: "full_name",
    _systemfield_email: "email",
    _systemfield_resume: "resume",
    _systemfield_location: "location",
  };
  if (byKey[key]) return byKey[key]!;
  for (const [re, f] of STD_BY_LABEL) if (re.test(label.trim())) return f;
  return null;
}

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// ---------- Greenhouse: GET boards-api /jobs/{id}?questions=true ----------
interface GhField {
  name: string;
  type: string;
  values?: { label: string; value: string | number }[];
}
interface GhQuestion {
  label: string;
  required: boolean;
  description?: string | null;
  fields: GhField[];
}

const GH_TYPES: Record<string, FormQuestionType> = {
  input_text: "text",
  textarea: "textarea",
  input_file: "file",
  multi_value_single_select: "select",
  multi_value_multi_select: "multi_select",
};

export function parseGreenhouseQuestions(j: {
  questions?: GhQuestion[];
  location_questions?: GhQuestion[];
  compliance?: { type: string; questions: GhQuestion[] }[] | null;
}): FormQuestion[] {
  const out: FormQuestion[] = [];
  const add = (q: GhQuestion, group: string | null) => {
    // Resume / cover letter come as a file field plus a text alternative: keep the first (file).
    const f = q.fields.find((x) => GH_TYPES[x.type]) ?? null;
    if (!f) return;
    const label = q.label.replace(/\s+/g, " ").trim();
    out.push({
      key: f.name,
      label,
      description: q.description
        ? decode(q.description)
            .replace(/<[^>]+>/g, "")
            .trim() || null
        : null,
      type: GH_TYPES[f.type]!,
      required: !!q.required,
      options: f.values?.length ? f.values.map((v) => ({ label: v.label, value: String(v.value) })) : null,
      standard: group === "eeo" ? null : standardFor(label, f.name),
      group,
    });
  };
  for (const q of j.questions ?? []) add(q, null);
  for (const q of j.location_questions ?? []) add(q, "location");
  for (const c of j.compliance ?? []) for (const q of c.questions ?? []) add(q, "eeo");
  return out;
}

// ---------- Lever: the hosted apply page embeds question templates as JSON ----------
interface LeverField {
  type: string;
  text: string;
  description?: string;
  required: boolean;
  options?: { text: string; optionId?: string }[];
}
const LEVER_TYPES: Record<string, FormQuestionType> = {
  "multiple-choice": "select",
  dropdown: "select",
  "multiple-select": "multi_select",
  text: "text",
  textarea: "textarea",
  "yes-no": "boolean",
  "file-upload": "file",
  date: "date",
};

export function parseLeverApplyPage(html: string): FormQuestion[] {
  const out: FormQuestion[] = [];
  const std: [string, string, FormQuestionType, boolean][] = [
    ["resume", "Resume/CV", "file", true],
    ["name", "Full name", "text", true],
    ["email", "Email", "text", true],
    ["phone", "Phone", "text", false],
    ["location", "Current location", "location", false],
    ["org", "Current company", "text", false],
    ["urls[LinkedIn]", "LinkedIn URL", "text", false],
    ["urls[GitHub]", "GitHub URL", "text", false],
    ["urls[Portfolio]", "Portfolio URL", "text", false],
    ["urls[Other]", "Other website", "text", false],
    ["pronouns", "Pronouns", "multi_select", false],
  ];
  for (const [key, label, type, required] of std) {
    if (html.includes(`name="${key}"`))
      out.push({
        key,
        label,
        description: null,
        type,
        required,
        options: null,
        standard: standardFor(label, key),
        group: null,
      });
  }
  const re = /<input[^>]*name="(cards|surveysResponses)\[([^\]]+)\]\[baseTemplate\]"[^>]*>/g;
  for (const m of html.matchAll(re)) {
    const value = m[0].match(/value="([^"]*)"/)?.[1];
    if (!value) continue;
    let tpl: { text?: string; fields?: LeverField[] };
    try {
      tpl = JSON.parse(decode(value));
    } catch {
      continue;
    }
    const survey = m[1] === "surveysResponses";
    (tpl.fields ?? []).forEach((f, i) => {
      const type = LEVER_TYPES[f.type];
      if (!type) return;
      out.push({
        key: survey ? `surveysResponses[${m[2]}][responses][field${i}]` : `cards[${m[2]}][field${i}]`,
        label: f.text.trim(),
        description: f.description?.trim() || null,
        type,
        required: !!f.required,
        options: f.options?.length ? f.options.map((o) => ({ label: o.text, value: o.text })) : null,
        standard: null,
        group: survey ? "eeo" : (tpl.text ?? null),
      });
    });
  }
  return out;
}

// ---------- Ashby: public non-user GraphQL (ApiJobPosting.applicationForm) ----------
const ASHBY_QUERY =
  "query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) { jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) { id title applicationForm { sections { title fieldEntries { ... on FormFieldEntry { id field isRequired } } } } } }";
const ASHBY_TYPES: Record<string, FormQuestionType> = {
  String: "text",
  Email: "text",
  Phone: "text",
  File: "file",
  Boolean: "boolean",
  LongText: "textarea",
  ValueSelect: "select",
  MultiValueSelect: "multi_select",
  Number: "number",
  Date: "date",
  Location: "location",
};

export function parseAshbyForm(j: {
  data?: {
    jobPosting?: {
      applicationForm?: {
        sections?: {
          title?: string | null;
          fieldEntries: {
            field?: {
              path: string;
              title: string;
              type: string;
              selectableValues?: { label: string; value: string }[];
            };
            isRequired?: boolean;
          }[];
        }[];
      };
    } | null;
  };
}): FormQuestion[] {
  const out: FormQuestion[] = [];
  for (const s of j.data?.jobPosting?.applicationForm?.sections ?? []) {
    for (const e of s.fieldEntries) {
      const f = e.field;
      if (!f) continue;
      const type = ASHBY_TYPES[f.type];
      if (!type) continue;
      out.push({
        key: f.path,
        label: f.title.replace(/\s+/g, " ").trim(),
        description: null,
        type,
        required: !!e.isRequired,
        options: f.selectableValues?.length
          ? f.selectableValues.map((v) => ({ label: v.label, value: v.value }))
          : null,
        standard: f.type === "Email" ? "email" : f.type === "Phone" ? "phone" : standardFor(f.title, f.path),
        group: s.title ?? null,
      });
    }
  }
  return out;
}

/**
 * Fetches a posting's form questions where the ATS exposes them (Greenhouse, Lever, Ashby). Returns null when the
 * form can only be discovered at apply time.
 */
export async function fetchFormQuestions(
  fetchImpl: FetchLike,
  posting: Parameters<typeof formLocator>[0],
): Promise<{ ats: string; questions: FormQuestion[] } | null> {
  const loc = formLocator(posting);
  if (!loc) return null;
  if (loc.ats === "greenhouse") {
    const j = await getJson<Parameters<typeof parseGreenhouseQuestions>[0]>(
      fetchImpl,
      `https://boards-api.greenhouse.io/v1/boards/${loc.slug}/jobs/${loc.jobId}?questions=true`,
    );
    return { ats: "greenhouse", questions: parseGreenhouseQuestions(j) };
  }
  if (loc.ats === "lever") {
    const html = await getText(fetchImpl, `https://jobs.lever.co/${loc.slug}/${loc.jobId}/apply`);
    return { ats: "lever", questions: parseLeverApplyPage(html) };
  }
  const j = await getJson<Parameters<typeof parseAshbyForm>[0]>(
    fetchImpl,
    "https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operationName: "ApiJobPosting",
        variables: { organizationHostedJobsPageName: loc.slug, jobPostingId: loc.jobId },
        query: ASHBY_QUERY,
      }),
    },
  );
  return { ats: "ashby", questions: parseAshbyForm(j) };
}
