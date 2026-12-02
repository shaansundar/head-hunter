import { companies, emails, eq, getDb, getPool, ilike, jobPostings, notify, publish } from "@hh/db";
import { ATS_SENDER_DOMAINS, type GmailApi, labelMessage, senderDomain } from "@hh/integrations";
import { extract } from "@hh/llm";
import { z } from "zod";
import { type EvalCase, partialMatch, registerEval } from "./evals";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const EMAIL_CATEGORIES = [
  "application_confirmation",
  "rejection",
  "interview_invite",
  "assessment",
  "recruiter_inbound",
  "reply_positive",
  "reply_neutral",
  "reply_negative",
  "out_of_office",
  "referral_offer",
  "otp_or_verification",
  "job_alert",
  "other",
] as const;
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];

export const EmailClassification = z.object({
  category: z.enum(EMAIL_CATEGORIES),
  confidence: z.number(),
  summary: z.string(),
  entity: z.object({ company: z.string().nullable(), roleTitle: z.string().nullable() }),
  otpCode: z.string().nullable(),
  verificationLink: z.string().nullable(),
  interviewTimes: z.array(z.string()),
  deadline: z.string().nullable(),
  doNotContact: z.boolean(),
  needsAttention: z.boolean(),
});
export type EmailClassification = z.infer<typeof EmailClassification>;

export type Email = typeof emails.$inferSelect;
export type TriageEffect = (
  email: Email,
  c: EmailClassification,
  link: { kind: string; id: string } | null,
) => Promise<void>;
const effects = new Map<EmailCategory, TriageEffect[]>();

/** Later phases attach status transitions to categories (applications confirmed/rejected, outreach replies). */
export function onTriaged(category: EmailCategory | EmailCategory[], fx: TriageEffect) {
  for (const c of Array.isArray(category) ? category : [category]) effects.set(c, [...(effects.get(c) ?? []), fx]);
}

type Linker = (email: Email, c: EmailClassification | null) => Promise<{ kind: string; id: string } | null>;
const linkers: Linker[] = [];
/** Entity linkers, tried in order before the LLM's guess (thread → sender/contact → ATS domain + company + title). */
export function addEntityLinker(l: Linker, opts: { first?: boolean } = {}) {
  if (opts.first) linkers.unshift(l);
  else linkers.push(l);
}

/** The pursuit list given to the model for linking: shortlisted postings and watched companies (stable order). */
export async function pursuitList(): Promise<string> {
  const { rows } = await getPool().query<{ company_name: string; title: string }>(
    `select company_name, title from job_postings where status in ('shortlisted','scored') order by first_seen_at desc limit 80`,
  );
  const watched = await getDb()
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.watch, true))
    .limit(80);
  return [
    "## Roles being pursued",
    ...rows.map((r) => `- ${r.company_name}: ${r.title}`),
    "## Watched companies",
    ...watched.map((w) => `- ${w.name}`),
  ].join("\n");
}

/** Fallback linking from the model's company/role guess to a posting or company. */
async function linkFromGuess(c: EmailClassification): Promise<{ kind: string; id: string } | null> {
  const company = c.entity.company?.trim();
  if (!company) return null;
  if (c.entity.roleTitle) {
    const [p] = await getDb()
      .select({ id: jobPostings.id })
      .from(jobPostings)
      .where(ilike(jobPostings.companyName, company))
      .limit(5);
    if (p) {
      const { rows } = await getPool().query<{ id: string }>(
        "select id from job_postings where company_name ilike $1 and title ilike $2 order by last_seen_at desc limit 1",
        [company, `%${c.entity.roleTitle.split(/[,(-]/)[0]!.trim()}%`],
      );
      if (rows[0]) return { kind: "posting", id: rows[0].id };
    }
  }
  const [co] = await getDb()
    .select({ id: companies.id })
    .from(companies)
    .where(ilike(companies.name, company))
    .limit(1);
  return co ? { kind: "company", id: co.id } : null;
}

/** Inbound recruiter messages become postings in the Leads lane (SPEC §12). */
async function createLead(email: Email, c: EmailClassification) {
  const title = c.entity.roleTitle ?? `Lead: ${email.subject.slice(0, 80)}`;
  const company = c.entity.company ?? (senderDomain(email.from).split(".")[0] || "Unknown");
  const [row] = await getDb()
    .insert(jobPostings)
    .values({
      companyName: company,
      title,
      titleNorm: title.toLowerCase(),
      descriptionMd: email.bodyText.slice(0, 8000),
      fingerprint: `lead:${email.gmailId}`,
      lead: true,
      status: "discovered",
      eligibility: "unclear",
    })
    .onConflictDoNothing({ target: jobPostings.fingerprint })
    .returning({ id: jobPostings.id });
  return row ? { kind: "posting", id: row.id } : null;
}

const ALERT: Partial<Record<EmailCategory, string>> = {
  interview_invite: "Interview invite",
  assessment: "Assessment to complete",
  reply_positive: "Positive reply",
  recruiter_inbound: "Recruiter reached out",
  referral_offer: "Referral offer",
};

export interface EmailForTriage {
  id?: string;
  from: string;
  to: string;
  subject: string;
  receivedAt: Date | string;
  bodyText: string;
}

/** Classifies one email against the pursuit list (pure LLM step; used by triage and by `pnpm eval inbox_triage`). */
export async function classifyEmail(email: EmailForTriage, context: string) {
  const at = typeof email.receivedAt === "string" ? email.receivedAt : email.receivedAt.toISOString();
  return extract({
    agent: "inbox_triage",
    prompt: prompt("inbox_triage"),
    schema: EmailClassification,
    context,
    content: `<email>\nFrom: ${email.from}\nTo: ${email.to}\nSubject: ${email.subject}\nDate: ${at}\n\n${email.bodyText.slice(0, 12_000)}\n</email>`,
    entityRef: email.id ? { kind: "email", id: email.id } : undefined,
    input: { emailId: email.id ?? null, from: email.from, subject: email.subject },
    maxTokens: 4000,
  });
}

/** Triage one stored email: classify, link, apply effects, alert, label in Gmail. */
export async function triageEmail(emailId: string, gmail?: GmailApi | null) {
  const [email] = await getDb().select().from(emails).where(eq(emails.id, emailId)).limit(1);
  if (!email) throw new Error(`email ${emailId} not found`);
  const res = await classifyEmail(email, await pursuitList());
  if (res.status !== "succeeded" || !res.output) {
    await getDb().update(emails).set({ triageRunId: res.runId }).where(eq(emails.id, emailId));
    return { ...res, link: null };
  }
  const c = res.output;
  let link: { kind: string; id: string } | null = null;
  for (const l of linkers) {
    link = await l(email, c);
    if (link) break;
  }
  link ??= c.category === "recruiter_inbound" ? await createLead(email, c) : await linkFromGuess(c);
  const isAts = ATS_SENDER_DOMAINS.some((d) => senderDomain(email.from).endsWith(d));
  await getDb()
    .update(emails)
    .set({
      classification: c.category,
      confidence: c.confidence,
      entityRef: link,
      extracted: { ...(email.extracted ?? {}), ...c, fromAts: isAts },
      triageRunId: res.runId,
      processedAt: new Date(),
    })
    .where(eq(emails.id, emailId));
  for (const fx of effects.get(c.category) ?? []) await fx(email, c, link);
  if (ALERT[c.category]) {
    await notify({
      kind: "reply",
      title: `${ALERT[c.category]}: ${c.entity.company ?? email.from}`,
      body: `${c.summary}${c.interviewTimes.length ? `\nTimes: ${c.interviewTimes.join("; ")}` : ""}${c.deadline ? `\nDeadline: ${c.deadline}` : ""}`,
      priority: "high",
    });
  }
  if (gmail) await labelMessage(gmail, email.gmailId, c.category).catch(() => {});
  await publish({ type: "email.triaged", emailId, category: c.category });
  return { ...res, link };
}

registerAgent({
  name: "inbox_triage",
  description: "A12: classify an email, link it to a posting/application, extract OTPs and interview times.",
  input: z.object({ emailId: z.string() }),
  run: (input) => triageEmail(input.emailId),
});

/** Golden set: fixtures/evals/inbox_triage (category, entity, OTP/link, do-not-contact). Category accuracy is the headline. */
registerEval("inbox_triage", {
  run: (c: EvalCase) => {
    const i = c.input as { email: EmailForTriage; context: string };
    return classifyEmail(i.email, i.context);
  },
  grade: (c, r) => {
    const exp = c.expect as Record<string, unknown>;
    const out = r.output as EmailClassification;
    const categoryOk = out.category === exp.category;
    const restOk = partialMatch(exp, out);
    return {
      score: (categoryOk ? 0.7 : 0) + (restOk ? 0.3 : 0),
      pass: categoryOk && restOk,
      notes: categoryOk ? undefined : `got ${out.category}`,
    };
  },
  summarize: (rows) => {
    const ok = rows.filter(
      (x) => (x.r.output as EmailClassification | null)?.category === (x.c.expect as { category: string }).category,
    ).length;
    return `category accuracy ${ok}/${rows.length}`;
  },
});
