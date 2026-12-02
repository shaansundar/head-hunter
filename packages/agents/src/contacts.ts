import { resolveMx } from "node:dns/promises";
import type { ActionGateway } from "@hh/core";
import {
  and,
  type applications,
  companies,
  contactLinks,
  contacts,
  eq,
  getApplication,
  getDb,
  getPool,
  getSetting,
  ilike,
  jobPostings,
  matches,
  researchBriefs,
  tracks,
} from "@hh/db";
import {
  createMonid,
  type MonidClient,
  MonidError,
  monidConfigured,
  monidCost,
  monidInput,
  monidOk,
} from "@hh/integrations";
import { defineAgent, runAgent, tool } from "@hh/llm";
import { z } from "zod";
import { hiringTeam, type LinkedInDeps, peopleSearch } from "./linkedin";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

// ---------------------------------------------------------------------------------------------------------------
// Email patterns (SPEC §11.2 step 5)

export const EMAIL_PATTERNS = [
  "{first}.{last}",
  "{first}",
  "{f}{last}",
  "{first}{l}",
  "{first}_{last}",
  "{f}.{last}",
  "{first}{last}",
  "{last}.{first}",
  "{last}",
] as const;

function nameParts(fullName: string) {
  const parts = fullName
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s-]/g, "")
    .split(/\s+/)
    .filter(Boolean);
  return { first: parts[0] ?? "", last: parts.length > 1 ? parts[parts.length - 1]! : "" };
}

export function applyPattern(pattern: string, fullName: string, domain: string): string | null {
  const { first, last } = nameParts(fullName);
  if (!first || (pattern.includes("{last}") && !last) || (pattern.includes("{l}") && !last)) return null;
  const local = pattern
    .replace("{first}", first)
    .replace("{last}", last)
    .replace("{f}", first[0]!)
    .replace("{l}", last[0] ?? "");
  return `${local}@${domain}`;
}

/** The pattern most consistent with known (name, email) pairs at a domain. */
export function inferPattern(
  known: { name: string; email: string }[],
  domain: string,
): { pattern: string; support: number } | null {
  let best: { pattern: string; support: number } | null = null;
  for (const p of EMAIL_PATTERNS) {
    const support = known.filter(
      (k) => k.email.toLowerCase().endsWith(`@${domain}`) && applyPattern(p, k.name, domain) === k.email.toLowerCase(),
    ).length;
    if (support > 0 && (!best || support > best.support)) best = { pattern: p, support };
  }
  return best;
}

export type MxCheck = (domain: string) => Promise<boolean>;
export const mxCheck: MxCheck = async (domain) => {
  try {
    return (await resolveMx(domain)).length > 0;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Contacts

export type RoleType = "hiring_manager" | "recruiter" | "peer" | "other";

export async function upsertContact(c: {
  companyId: string | null;
  companyName: string;
  fullName: string;
  title?: string | null;
  roleType: RoleType;
  linkedinUrl?: string | null;
  email?: string | null;
  emailStatus?: string | null;
  emailSource?: string | null;
  location?: string | null;
  source: string;
  confidence?: number;
}) {
  const linkedinUrl = c.linkedinUrl ? c.linkedinUrl.replace(/[?#].*$/, "").replace(/\/?$/, "/") : null;
  const db = getDb();
  const [existing] = linkedinUrl
    ? await db.select().from(contacts).where(eq(contacts.linkedinUrl, linkedinUrl)).limit(1)
    : c.email
      ? await db.select().from(contacts).where(eq(contacts.email, c.email.toLowerCase())).limit(1)
      : await db
          .select()
          .from(contacts)
          .where(and(ilike(contacts.fullName, c.fullName), ilike(contacts.companyName, c.companyName)))
          .limit(1);
  const values = {
    companyId: c.companyId,
    companyName: c.companyName,
    fullName: c.fullName.trim(),
    title: c.title ?? null,
    roleType: c.roleType,
    linkedinUrl,
    email: c.email?.toLowerCase() ?? null,
    emailStatus: c.emailStatus ?? (c.email ? "unknown" : null),
    emailSource: c.emailSource ?? null,
    location: c.location ?? null,
    source: c.source,
    confidence: c.confidence ?? 0.6,
  };
  if (existing) {
    // Keep the better email: verified beats guessed.
    const keepEmail = existing.email && existing.emailStatus === "verified" && values.emailStatus !== "verified";
    const [row] = await db
      .update(contacts)
      .set({
        ...values,
        linkedinUrl: values.linkedinUrl ?? existing.linkedinUrl,
        email: keepEmail ? existing.email : (values.email ?? existing.email),
        emailStatus: keepEmail ? existing.emailStatus : values.email ? values.emailStatus : existing.emailStatus,
        emailSource: keepEmail ? existing.emailSource : values.email ? values.emailSource : existing.emailSource,
        title: values.title ?? existing.title,
        doNotContact: existing.doNotContact,
        updatedAt: new Date(),
      })
      .where(eq(contacts.id, existing.id))
      .returning();
    return row!;
  }
  const [row] = await db.insert(contacts).values(values).returning();
  return row!;
}

export async function linkContact(contactId: string, applicationId: string, relevance: number, reason: string) {
  await getDb()
    .insert(contactLinks)
    .values({ contactId, applicationId, relevance, reason })
    .onConflictDoUpdate({
      target: [contactLinks.contactId, contactLinks.applicationId],
      set: { relevance, reason, updatedAt: new Date() },
    });
}

/** Names the posting itself mentions ("reporting to Priya Sharma, Head of Data"). */
export function postingPeople(description: string): { name: string; title: string | null }[] {
  const out: { name: string; title: string | null }[] = [];
  const re =
    /(?:report(?:s|ing)? (?:directly )?to|work(?:ing)? closely with|hiring manager(?: is)?:?)\s+([A-Z][a-z]+(?:\s[A-Z][a-z]+){1,2})(?:,\s*(?:our\s+)?([A-Z][\w &/-]{2,60}))?/g;
  for (const m of description.matchAll(re)) out.push({ name: m[1]!, title: m[2]?.trim() ?? null });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Monid (tier A only, within budget): pinned endpoints from `hh monid:setup`

export interface FinderDeps {
  gateway: ActionGateway;
  linkedin?: LinkedInDeps | null;
  monid?: MonidClient | null;
  mx?: MxCheck;
}

async function monidRun(
  deps: FinderDeps,
  purpose: "emailFinder" | "emailVerifier",
  input: Record<string, unknown>,
  target: { kind: string; id: string },
) {
  const cfg = await getSetting("monid");
  const ep = cfg.endpoints[purpose];
  const client = deps.monid ?? (monidConfigured() ? createMonid() : null);
  if (!ep || !client) return { ok: false as const, reason: "Monid not set up (pnpm hh monid:setup)" };
  const r = await deps.gateway.execute({
    type: "monid.call",
    idempotencyKey: `monid:${purpose}:${JSON.stringify(input)}`,
    target,
    meta: { estimatedCostUsd: ep.price ?? 0.05, provider: ep.provider, endpoint: ep.endpoint, autopilotEligible: true },
    perform: async () => {
      const run = await client.run(ep.provider, ep.endpoint, monidInput({ ...ep.defaults, ...input }, ep.params));
      return { result: run, costUsd: monidCost(run), externalId: run.runId };
    },
  });
  if (r.status === "performed" && r.outcome.result) {
    const run = r.outcome.result;
    return monidOk(run)
      ? { ok: true as const, output: run.output as Record<string, unknown> }
      : { ok: false as const, reason: `provider ${run.providerResponse?.httpStatus}` };
  }
  if (r.status === "performed") return { ok: false as const, reason: "dry run" };
  if (r.status === "failed")
    return {
      ok: false as const,
      reason: r.error.includes("402") ? "Monid wallet empty: falling back to guessed emails" : r.error,
    };
  if (r.status === "blocked") return { ok: false as const, reason: `${r.reason}: ${r.detail}` };
  return { ok: false as const, reason: "duplicate" };
}

/** Reads an email out of a provider's output whatever its shape (Hunter, Apollo, ContactOut…). */
function pickEmail(o: unknown): { email: string | null; verified: boolean | null } {
  const s = JSON.stringify(o ?? {});
  const email = s.match(/"(?:email|work_email|address)"\s*:\s*"([^"@\s]+@[^"\s]+)"/i)?.[1] ?? null;
  const verified = /"(?:status|result|verification)"\s*:\s*"(valid|deliverable|verified)"/i.test(s)
    ? true
    : /"(?:status|result)"\s*:\s*"(invalid|undeliverable)"/i.test(s)
      ? false
      : null;
  return { email, verified };
}

// ---------------------------------------------------------------------------------------------------------------
// A10 Contact Finder

export const ContactFinderInput = z.object({ applicationId: z.string() });
export type ContactFinderInput = z.infer<typeof ContactFinderInput>;
export const ContactFinderResult = z.object({
  contacts: z.array(
    z.object({
      contactId: z.string(),
      roleType: z.enum(["hiring_manager", "recruiter", "peer", "other"]),
      relevance: z.number(),
      reason: z.string(),
    }),
  ),
  notes: z.string(),
});
export type ContactFinderResult = z.infer<typeof ContactFinderResult>;

let finderDeps: FinderDeps | null = null;
export function setFinderDeps(d: FinderDeps | null) {
  finderDeps = d;
}

async function appContext(applicationId: string) {
  const app = (await getApplication(applicationId))!;
  const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1);
  const [co] = p?.companyId ? await getDb().select().from(companies).where(eq(companies.id, p.companyId)).limit(1) : [];
  const [m] = app.matchId ? await getDb().select().from(matches).where(eq(matches.id, app.matchId)).limit(1) : [];
  const [t] = app.trackId ? await getDb().select().from(tracks).where(eq(tracks.id, app.trackId)).limit(1) : [];
  return { app, posting: p!, company: co ?? null, tier: m?.tier ?? null, track: t ?? null };
}

export const contactFinderAgent = defineAgent({
  name: "contact_finder",
  prompt: prompt("contact_finder"),
  output: ContactFinderResult,
  limits: { maxIterations: 24, maxCostUsd: 1 },
  maxTokens: 8000,
  serverTools: ["web_search", "web_fetch"],
  tools: (_ctx, input: ContactFinderInput) => {
    const deps = () =>
      finderDeps ??
      (() => {
        throw new Error("contact finder dependencies not set");
      })();
    return [
      tool({
        name: "get_application",
        description:
          "The role, company (domain, size), track family, tier, the posting text, the research brief, and people the posting itself names.",
        input: z.object({}),
        run: async () => {
          const c = await appContext(input.applicationId);
          const [brief] = c.app.researchBriefId
            ? await getDb().select().from(researchBriefs).where(eq(researchBriefs.id, c.app.researchBriefId)).limit(1)
            : [];
          return {
            role: c.posting.title,
            company: c.posting.companyName,
            domain: c.company?.domain ?? null,
            tier: c.tier,
            family: c.track?.family ?? null,
            linkedinJobUrl:
              c.posting.applyUrl && /linkedin\.com\/jobs\/view/.test(c.posting.applyUrl) ? c.posting.applyUrl : null,
            peopleNamedInPosting: postingPeople(c.posting.descriptionMd),
            description: c.posting.descriptionMd.slice(0, 6000),
            research: brief?.brief ?? null,
            monidAllowed: c.tier === "A",
          };
        },
      }),
      tool({
        name: "linkedin_hiring_team",
        description: "The 'Meet the hiring team' people on the LinkedIn job page (needs the logged-in browser).",
        input: z.object({ job_url: z.string() }),
        run: async ({ job_url }) => {
          const li = deps().linkedin;
          if (!li) return { people: [], note: "LinkedIn is not available (no session)" };
          return { people: await hiringTeam(li, job_url) };
        },
      }),
      tool({
        name: "linkedin_people_search",
        description: "People at the company matching title patterns (counts against the daily search cap).",
        input: z.object({ company: z.string(), titles: z.array(z.string()).min(1).max(3) }),
        run: async ({ company, titles }) => {
          const li = deps().linkedin;
          if (!li) return { people: [], note: "LinkedIn is not available (no session)" };
          return { people: await peopleSearch(li, company, titles) };
        },
      }),
      tool({
        name: "email_patterns",
        description:
          "Infer the company's email pattern from known addresses (pairs you found on the website, GitHub or press), MX-check the domain, and guess an address for a name. Guesses are marked 'guessed'.",
        input: z.object({
          domain: z.string(),
          known: z.array(z.object({ name: z.string(), email: z.string() })),
          full_name: z.string(),
        }),
        run: async ({ domain, known, full_name }) => {
          const { rows } = await getPool().query<{ full_name: string; email: string }>(
            "select full_name, email from contacts where email like $1 and email_status = 'verified'",
            [`%@${domain}`],
          );
          const pairs = [...known, ...rows.map((r) => ({ name: r.full_name, email: r.email }))];
          const pattern = inferPattern(pairs, domain);
          const mx = await (deps().mx ?? mxCheck)(domain);
          const guess = pattern
            ? applyPattern(pattern.pattern, full_name, domain)
            : applyPattern("{first}.{last}", full_name, domain);
          return {
            mx,
            pattern,
            guess,
            status: mx ? "guessed" : "invalid",
            note: pattern
              ? `pattern supported by ${pattern.support} known address(es)`
              : "no known addresses: first.last is only a fallback guess",
          };
        },
      }),
      tool({
        name: "monid_find_email",
        description:
          "Paid: find a verified work email (tier-A applications only, within the monthly budget). Use only after the free routes fail.",
        input: z.object({ full_name: z.string(), domain: z.string() }),
        run: async ({ full_name, domain }) => {
          const c = await appContext(input.applicationId);
          if (c.tier !== "A") return { ok: false, reason: "Monid is reserved for tier-A applications" };
          const { first, last } = nameParts(full_name);
          const r = await monidRun(
            deps(),
            "emailFinder",
            { domain, full_name, first_name: first, last_name: last },
            { kind: "application", id: input.applicationId },
          );
          return r.ok ? { ok: true, ...pickEmail(r.output) } : r;
        },
      }),
      tool({
        name: "monid_verify_email",
        description: "Paid: verify an email address (tier A only).",
        input: z.object({ email: z.string() }),
        run: async ({ email }) => {
          const c = await appContext(input.applicationId);
          if (c.tier !== "A") return { ok: false, reason: "Monid is reserved for tier-A applications" };
          const r = await monidRun(
            deps(),
            "emailVerifier",
            { email },
            { kind: "application", id: input.applicationId },
          );
          return r.ok ? { ok: true, ...pickEmail({ email, ...(r.output as object) }) } : r;
        },
      }),
      tool({
        name: "upsert_contact",
        description:
          "Save a person (deduplicated by LinkedIn URL, email or name) and link them to this application with a relevance score.",
        input: z.object({
          full_name: z.string(),
          title: z.string().nullable(),
          role_type: z.enum(["hiring_manager", "recruiter", "peer", "other"]),
          linkedin_url: z.string().nullable(),
          email: z.string().nullable(),
          email_status: z.enum(["verified", "guessed", "invalid", "unknown"]).nullable(),
          email_source: z.enum(["posting", "website", "pattern", "monid", "manual"]).nullable(),
          location: z.string().nullable(),
          source: z.enum(["posting", "linkedin_hiring_team", "linkedin_search", "team_page", "monid", "manual"]),
          relevance: z.number().min(0).max(1),
          reason: z.string(),
        }),
        run: async (c) => {
          const ctx = await appContext(input.applicationId);
          const row = await upsertContact({
            companyId: ctx.posting.companyId,
            companyName: ctx.posting.companyName,
            fullName: c.full_name,
            title: c.title,
            roleType: c.role_type,
            linkedinUrl: c.linkedin_url,
            email: c.email,
            emailStatus: c.email_status,
            emailSource: c.email_source,
            location: c.location,
            source: c.source,
            confidence: c.relevance,
          });
          await linkContact(row.id, input.applicationId, c.relevance, c.reason);
          return { contactId: row.id, doNotContact: row.doNotContact, lastContactedAt: row.lastContactedAt };
        },
      }),
    ];
  },
  task: async (input: ContactFinderInput) => {
    const c = await appContext(input.applicationId);
    return `Find the hiring manager and the recruiter (and optionally one peer) for: ${c.posting.title} at ${c.posting.companyName}. Tier ${c.tier ?? "?"}. Start with get_application.`;
  },
});

/** Runs A10 for an application, then keeps the top contacts (≤ 2, quality-first; nobody contacted in the last 30 days). */
export async function findContacts(applicationId: string, deps: FinderDeps) {
  setFinderDeps(deps);
  const res = await runAgent(
    contactFinderAgent,
    { applicationId },
    { entityRef: { kind: "application", id: applicationId } },
  );
  if (res.status !== "succeeded" || !res.output) return { ...res, chosen: [] as string[] };
  const since = Date.now() - 30 * 86_400_000;
  const ranked = [...res.output.contacts].sort(
    (a, b) =>
      (b.roleType === "hiring_manager" ? 1 : 0) - (a.roleType === "hiring_manager" ? 1 : 0) ||
      b.relevance - a.relevance,
  );
  const chosen: string[] = [];
  for (const c of ranked) {
    if (chosen.length >= 2) break;
    const [row] = await getDb().select().from(contacts).where(eq(contacts.id, c.contactId)).limit(1);
    if (!row || row.doNotContact || (row.lastContactedAt && row.lastContactedAt.getTime() > since)) continue;
    if (!row.email && !row.linkedinUrl) continue;
    chosen.push(row.id);
  }
  return { ...res, chosen };
}

registerAgent({
  name: "contact_finder",
  description: "A10: find and rank the hiring manager, recruiter and peers for an application (free routes first).",
  input: ContactFinderInput,
  run: (input, opts) =>
    runAgent(contactFinderAgent, input, { entityRef: { kind: "application", id: input.applicationId }, ...opts }),
});

export type Application = typeof applications.$inferSelect;
export { MonidError };
