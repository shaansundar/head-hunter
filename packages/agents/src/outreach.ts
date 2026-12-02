import { type ActionGateway, type GatewayResult, zonedParts } from "@hh/core";
import {
  addApplicationEvent,
  and,
  approvals,
  buildMasterProfile,
  companies,
  contacts,
  createApproval,
  decideApproval,
  enqueue,
  eq,
  getApplication,
  getDb,
  getPool,
  getSetting,
  inArray,
  jobPostings,
  keyValueMap,
  matches,
  outreachMessages,
  outreachThreads,
  profileToContext,
  recordStyleEdit,
  researchBriefs,
} from "@hh/db";
import { type GmailApi, sendGmail } from "@hh/integrations";
import { extract } from "@hh/llm";
import { z } from "zod";
import { onApprovalDecided } from "./approvals";
import { auditFeedback, auditPackage } from "./auditor";
import { connectionState, type LinkedInDeps, sendInvite, sendMessage, withdrawInvite } from "./linkedin";
import { prompt } from "./prompts";
import { styleContext } from "./style";
import { addEntityLinker, onTriaged } from "./triage";

export const OPT_OUT = "If you'd rather not hear from me again, just reply \"no thanks\" and I won't follow up.";
export const LI_NOTE_MAX = 300;

export const OutreachDraft = z.object({
  hook: z.string().describe("The specific hook used, in a few words"),
  variants: z
    .array(
      z.object({
        variant: z.enum(["A", "B"]),
        subject: z.string().nullable(),
        body: z.string(),
        factRefs: z.array(z.string()),
      }),
    )
    .min(1)
    .max(2),
});
export type OutreachDraft = z.infer<typeof OutreachDraft>;

export type MessageKind = "email_cold" | "email_followup" | "li_invite" | "li_dm";

type Contact = typeof contacts.$inferSelect;
type Thread = typeof outreachThreads.$inferSelect;
type Message = typeof outreachMessages.$inferSelect;

/** Region → timezone, for recipient business hours (SPEC §6.5). */
const REGION_TZ: [RegExp, string][] = [
  [/uk|united kingdom|london|ireland|dublin/i, "Europe/London"],
  [/europe|germany|berlin|netherlands|amsterdam|france|paris|spain|sweden|poland|eu\b/i, "Europe/Berlin"],
  [/dubai|uae|middle east|saudi|riyadh|qatar/i, "Asia/Dubai"],
  [/singapore|sea\b|south-?east asia|malaysia|indonesia|vietnam|philippines/i, "Asia/Singapore"],
  [/us\b|usa|united states|new york|san francisco|america/i, "America/New_York"],
  [/india|bengaluru|bangalore|mumbai|delhi|pune|hyderabad|chennai/i, "Asia/Kolkata"],
];
export function recipientTz(hint: string | null | undefined): string {
  return REGION_TZ.find(([re]) => re.test(hint ?? ""))?.[1] ?? "Asia/Kolkata";
}

/** The next slot in the recipient's business hours (10:00–16:00, Tue–Thu preferred, Mon/Fri after 3 days). */
export function nextBusinessSlot(tz: string, from = new Date(), rand: () => number = Math.random): Date {
  const start = new Date(from.getTime() + 5 * 60_000);
  for (let i = 0; i < 7 * 24 * 4; i++) {
    const t = new Date(start.getTime() + i * 15 * 60_000);
    const z = zonedParts(t, tz);
    const preferred = z.weekday >= 2 && z.weekday <= 4;
    const ok = z.weekday >= 1 && z.weekday <= 5 && (preferred || i > 3 * 24 * 4);
    if (ok && z.hour >= 10 && z.hour < 16) return new Date(t.getTime() + Math.floor(rand() * 40) * 60_000);
  }
  return start;
}

async function context(threadId: string) {
  const [thread] = await getDb().select().from(outreachThreads).where(eq(outreachThreads.id, threadId)).limit(1);
  if (!thread) throw new Error(`thread ${threadId} not found`);
  const [contact] = await getDb().select().from(contacts).where(eq(contacts.id, thread.contactId)).limit(1);
  const app = thread.applicationId ? await getApplication(thread.applicationId) : null;
  const [posting] = app
    ? await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1)
    : [];
  const [company] = contact?.companyId
    ? await getDb().select().from(companies).where(eq(companies.id, contact.companyId)).limit(1)
    : [];
  const [brief] = app?.researchBriefId
    ? await getDb().select().from(researchBriefs).where(eq(researchBriefs.id, app.researchBriefId)).limit(1)
    : [];
  const [m] = app?.matchId ? await getDb().select().from(matches).where(eq(matches.id, app.matchId)).limit(1) : [];
  const history = await getDb().select().from(outreachMessages).where(eq(outreachMessages.threadId, threadId));
  return {
    thread,
    contact: contact!,
    app,
    posting: posting ?? null,
    company: company ?? null,
    brief: brief?.brief ?? null,
    tier: m?.tier ?? null,
    history: history.sort((a, b) => a.step - b.step),
  };
}

export async function ensureThread(
  contactId: string,
  applicationId: string | null,
  channel: "email" | "linkedin",
): Promise<Thread> {
  const where = applicationId
    ? and(
        eq(outreachThreads.contactId, contactId),
        eq(outreachThreads.applicationId, applicationId),
        eq(outreachThreads.channel, channel),
      )
    : and(eq(outreachThreads.contactId, contactId), eq(outreachThreads.channel, channel));
  const [t] = await getDb().select().from(outreachThreads).where(where).limit(1);
  if (t) return t;
  // Variants alternate across contacts so A/B reply rates are comparable.
  const n = (await getPool().query<{ n: number }>("select count(*)::int as n from outreach_threads")).rows[0]?.n ?? 0;
  const [row] = await getDb()
    .insert(outreachThreads)
    .values({ contactId, applicationId, channel, variant: n % 2 === 0 ? "A" : "B" })
    .returning();
  return row!;
}

/** LinkedIn without Premium: notes only for top targets while the monthly quota lasts (SPEC §11.3). */
export async function inviteNoteAllowed(contact: Contact, tier: string | null): Promise<boolean> {
  const li = await getSetting("linkedin");
  if (li.premium) return true;
  const used =
    (
      await getPool().query<{ n: number }>(
        "select count(*)::int as n from action_log where action_type = 'linkedin.invite' and status = 'performed' and (meta->>'withNote')::boolean and at >= date_trunc('month', now())",
      )
    ).rows[0]?.n ?? 0;
  return used < li.noteQuotaMonthly && contact.roleType === "hiring_manager" && tier === "A";
}

/**
 * A11 Outreach Writer → A8 audit → approval(kind=outreach) (SPEC §11.3). Invites without a note skip the writer.
 * Returns the created message (pending approval), or null when the draft could not pass the audit.
 */
export async function draftOutreach(threadId: string, step: number, kind: MessageKind): Promise<Message | null> {
  const c = await context(threadId);
  if (c.contact.doNotContact || c.thread.status !== "active") return null;
  const idempotencyKey =
    kind === "li_invite"
      ? `li-invite:${c.contact.id}`
      : kind.startsWith("li")
        ? `li-dm:${threadId}:${step}`
        : `email:${threadId}:${step}`;
  const [existing] = await getDb()
    .select()
    .from(outreachMessages)
    .where(eq(outreachMessages.idempotencyKey, idempotencyKey))
    .limit(1);
  if (existing) return existing;
  const withNote = kind === "li_invite" ? await inviteNoteAllowed(c.contact, c.tier) : true;
  let chosen: { subject: string | null; body: string; factRefs: string[]; variant: string } = {
    subject: null,
    body: "",
    factRefs: [],
    variant: c.thread.variant ?? "A",
  };
  let audit: Awaited<ReturnType<typeof auditPackage>> | null = null;
  if (withNote) {
    const kv = await keyValueMap("logistics");
    const profile = await buildMasterProfile();
    let feedback: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await extract({
        agent: "outreach_writer",
        prompt: prompt("outreach_writer"),
        schema: OutreachDraft,
        context: [profileToContext(profile), await styleContext(["outreach"])].filter(Boolean).join("\n\n"),
        content: [
          `Channel: ${kind} (step ${step})`,
          `To: ${c.contact.fullName}, ${c.contact.title ?? "unknown title"} (${c.contact.roleType}) at ${c.contact.companyName}`,
          c.posting ? `Role: ${c.posting.title} (application status: ${c.app?.status})` : "",
          c.brief ? `<research>\n${JSON.stringify(c.brief).slice(0, 4000)}\n</research>` : "",
          c.history.length
            ? `<thread>\n${c.history
                .filter((h) => h.status === "sent")
                .map((h) => `step ${h.step} (${h.kind}): ${h.subject ? `${h.subject}\n` : ""}${h.body}`)
                .join("\n---\n")}\n</thread>`
            : "",
          kind === "li_invite" ? `The note must be at most ${LI_NOTE_MAX} characters.` : "",
          feedback.length
            ? `The Truth Auditor rejected the last draft. Fix:\n${feedback.map((f) => `- ${f}`).join("\n")}`
            : "",
          `Candidate's first name for context: ${String(kv.full_name ?? profile.basics.name ?? "").split(" ")[0]}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        entityRef: { kind: "outreach_thread", id: threadId },
        input: { threadId, step, kind },
        maxTokens: 4000,
      });
      if (res.status !== "succeeded" || !res.output) return null;
      const v = res.output.variants.find((x) => x.variant === (c.thread.variant ?? "A")) ?? res.output.variants[0]!;
      const body = kind === "li_invite" ? v.body.trim().slice(0, LI_NOTE_MAX) : v.body.trim();
      audit = await auditPackage({
        ast: { meta: {} as never, sections: [] },
        baseAst: { meta: {} as never, sections: [] },
        keywords: [],
        extra: [{ id: `outreach:${threadId}:${step}`, kind: "outreach", text: body, factRefs: v.factRefs }],
        entityRef: { kind: "outreach_thread", id: threadId },
      });
      if (audit.pass) {
        chosen = { subject: v.subject, body, factRefs: v.factRefs, variant: v.variant };
        break;
      }
      feedback = auditFeedback(audit.report);
      if (attempt === 1) return null;
    }
  }
  const name = String((await keyValueMap("logistics")).full_name ?? "").trim();
  const isEmail = kind.startsWith("email");
  const firstSubject = c.history.find((h) => h.step === 1)?.subject ?? null;
  const subject = isEmail
    ? step > 1 && firstSubject
      ? firstSubject.startsWith("Re:")
        ? firstSubject
        : `Re: ${firstSubject}`
      : (chosen.subject ?? `${c.posting?.title ?? "Your team"}: application`)
    : null;
  const body = isEmail ? `${chosen.body}\n\n${name ? `${name}\n` : ""}\n${OPT_OUT}` : chosen.body;
  const [msg] = await getDb()
    .insert(outreachMessages)
    .values({
      threadId,
      step,
      kind,
      subject,
      body,
      variant: chosen.variant,
      factRefs: chosen.factRefs,
      status: "draft",
      idempotencyKey,
      audit: audit?.report ?? null,
    })
    .returning();
  const approval = await createApproval({
    kind: "outreach",
    title: `${kind === "li_invite" ? "LinkedIn invite" : kind === "li_dm" ? "LinkedIn message" : step === 1 ? "Email" : `Follow-up ${step - 1}`} to ${c.contact.fullName} (${c.contact.companyName})`,
    entityRef: { kind: "outreach_message", id: msg!.id },
    payload: {
      messageId: msg!.id,
      threadId,
      applicationId: c.app?.id ?? null,
      channel: isEmail ? "email" : "linkedin",
      kind,
      step,
      contactName: c.contact.fullName,
      contactTitle: c.contact.title,
      email: c.contact.email,
      emailStatus: c.contact.emailStatus,
      profileUrl: c.contact.linkedinUrl,
      subject,
      body: body || "(invite without a note)",
      variant: chosen.variant,
    },
    expiresInHours: 72,
    notify: {
      body: `${subject ? `Subject: ${subject}\n\n` : ""}${body || "(invite without a note)"}`,
      priority: "normal",
    },
  });
  const [updated] = await getDb()
    .update(outreachMessages)
    .set({ status: "pending_approval", approvalId: approval.id })
    .where(eq(outreachMessages.id, msg!.id))
    .returning();
  return updated!;
}

/** Schedules an approved message: emails in recipient business hours; LinkedIn on the browser queue. */
async function schedule(msg: Message) {
  const c = await context(msg.threadId);
  if (msg.kind.startsWith("email")) {
    const tz = recipientTz(c.company?.hqRegion ?? c.contact.location ?? c.posting?.locations?.[0]?.country ?? null);
    const at = nextBusinessSlot(tz);
    await getDb()
      .update(outreachMessages)
      .set({ status: "scheduled", scheduledFor: at })
      .where(eq(outreachMessages.id, msg.id));
    await enqueue(
      "outreach.send.email",
      { messageId: msg.id },
      { startAfter: Math.max(0, Math.round((at.getTime() - Date.now()) / 1000)), singletonKey: `send:${msg.id}` },
    );
  } else {
    const delay = 45 + Math.floor(Math.random() * 135); // 45–180 s jittered gaps
    await getDb()
      .update(outreachMessages)
      .set({ status: "scheduled", scheduledFor: new Date(Date.now() + delay * 1000) })
      .where(eq(outreachMessages.id, msg.id));
    await enqueue(
      "browser",
      { task: "li.send", messageId: msg.id },
      { startAfter: delay, singletonKey: `li:${msg.id}` },
    );
  }
}

onApprovalDecided("outreach", async (a) => {
  const ref = a.entityRef as { kind: string; id: string } | null;
  if (ref?.kind !== "outreach_message") return { skipped: "not an outreach approval" };
  const [msg] = await getDb().select().from(outreachMessages).where(eq(outreachMessages.id, ref.id)).limit(1);
  if (msg?.status !== "pending_approval") return { skipped: msg?.status ?? "gone" };
  if (a.status !== "approved") {
    await getDb()
      .update(outreachMessages)
      .set({ status: a.status === "rejected" ? "rejected_by_user" : "cancelled" })
      .where(eq(outreachMessages.id, msg.id));
    return { status: a.status };
  }
  const edited = (a.edits as { text?: string } | null)?.text?.trim();
  if (edited && edited !== msg.body) {
    await recordStyleEdit("outreach", msg.body, edited);
    await getDb()
      .update(outreachMessages)
      .set({ body: msg.kind === "li_invite" ? edited.slice(0, LI_NOTE_MAX) : edited })
      .where(eq(outreachMessages.id, msg.id));
  }
  const [fresh] = await getDb()
    .update(outreachMessages)
    .set({ status: "approved" })
    .where(eq(outreachMessages.id, msg.id))
    .returning();
  await schedule(fresh!);
  return { status: "scheduled" };
});

async function cancelThread(
  threadId: string,
  reason: string,
  status: "replied" | "cancelled" | "closed" = "cancelled",
) {
  await getDb().update(outreachThreads).set({ status, updatedAt: new Date() }).where(eq(outreachThreads.id, threadId));
  const open = await getDb()
    .select()
    .from(outreachMessages)
    .where(
      and(
        eq(outreachMessages.threadId, threadId),
        inArray(outreachMessages.status, ["draft", "pending_approval", "approved", "scheduled"]),
      ),
    );
  for (const m of open) {
    await getDb()
      .update(outreachMessages)
      .set({ status: "cancelled", error: reason })
      .where(eq(outreachMessages.id, m.id));
    if (m.approvalId) {
      const [ap] = await getDb().select().from(approvals).where(eq(approvals.id, m.approvalId)).limit(1);
      if (ap?.status === "pending")
        await decideApproval(ap.id, { status: "skipped", via: "system", reason }).catch(() => {});
    }
  }
  return open.length;
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

export interface OutreachDeps {
  gateway: ActionGateway;
  gmail?: GmailApi | null;
  linkedin?: LinkedInDeps | null;
}

/** `outreach.send.email`: one email step through the gateway, threaded on Gmail; schedules the next follow-up check. */
export async function sendEmailStep(messageId: string, deps: OutreachDeps) {
  const [msg] = await getDb().select().from(outreachMessages).where(eq(outreachMessages.id, messageId)).limit(1);
  if (msg?.status !== "scheduled") return { status: "skipped", reason: msg?.status ?? "gone" };
  const c = await context(msg.threadId);
  if (c.contact.doNotContact || c.thread.status !== "active") {
    await cancelThread(c.thread.id, "contact opted out or thread closed");
    return { status: "cancelled" };
  }
  if (!c.contact.email || c.contact.emailStatus === "invalid") return { status: "skipped", reason: "no usable email" };
  if (!deps.gmail) return { status: "skipped", reason: "Gmail not connected" };
  const first = c.history.find((h) => h.step === 1 && h.status === "sent");
  const prevIds = c.history
    .filter((h) => h.status === "sent" && h.externalId)
    .map((h) => (h.audit as { messageIdHeader?: string } | null)?.messageIdHeader)
    .filter(Boolean) as string[];
  const r: GatewayResult<{ gmailId: string; threadId: string; messageId: string }> = await deps.gateway.execute({
    type: msg.step === 1 ? "email.send_cold" : "email.send_followup",
    idempotencyKey: msg.idempotencyKey,
    target: { kind: "outreach_message", id: msg.id },
    approvalId: msg.approvalId,
    meta: {
      recipientDomain: c.contact.email.split("@")[1]!.toLowerCase(),
      recipientTz: recipientTz(c.company?.hqRegion ?? c.contact.location),
      threadId: c.thread.id,
    },
    perform: async () => {
      const sent = await sendGmail(
        deps.gmail!,
        {
          from: "",
          to: c.contact.email!,
          subject: msg.subject ?? "",
          text: msg.body,
          inReplyTo: prevIds.at(-1) ?? null,
          references: prevIds,
          headers: { "List-Unsubscribe": "<mailto:?subject=unsubscribe>" },
        },
        first ? c.thread.gmailThreadId : null,
      );
      return { result: sent, externalId: sent.gmailId };
    },
  });
  if (r.status === "performed" && !r.dryRun && r.outcome.result) {
    const s = r.outcome.result;
    await getDb()
      .update(outreachMessages)
      .set({
        status: "sent",
        sentAt: new Date(),
        externalId: s.gmailId,
        audit: { ...(msg.audit ?? {}), messageIdHeader: s.messageId },
      })
      .where(eq(outreachMessages.id, msg.id));
    await getDb()
      .update(outreachThreads)
      .set({ gmailThreadId: s.threadId, updatedAt: new Date() })
      .where(eq(outreachThreads.id, c.thread.id));
    await getDb().update(contacts).set({ lastContactedAt: new Date() }).where(eq(contacts.id, c.contact.id));
    if (c.app)
      await addApplicationEvent(c.app.id, "outreach_sent", {
        channel: "email",
        step: msg.step,
        contact: c.contact.fullName,
      });
    return { status: "sent" };
  }
  if (r.status === "performed") {
    await getDb()
      .update(outreachMessages)
      .set({ status: "sent", sentAt: new Date(), error: "dry run" })
      .where(eq(outreachMessages.id, msg.id));
    return { status: "dry_run" };
  }
  if (r.status === "blocked" && r.retryAt) {
    const wait = Math.max(60, Math.round((r.retryAt.getTime() - Date.now()) / 1000));
    await getDb().update(outreachMessages).set({ scheduledFor: r.retryAt }).where(eq(outreachMessages.id, msg.id));
    await enqueue(
      "outreach.send.email",
      { messageId },
      { startAfter: wait, singletonKey: `send:${msg.id}:${r.retryAt.getTime()}` },
    );
    return { status: "deferred", until: r.retryAt };
  }
  if (r.status === "duplicate") return { status: "duplicate" };
  await getDb()
    .update(outreachMessages)
    .set({
      status: r.status === "failed" ? "failed" : "scheduled",
      error: r.status === "failed" ? r.error : `${r.reason}: ${r.detail}`,
    })
    .where(eq(outreachMessages.id, msg.id));
  return { status: r.status };
}

/** `browser` li.send: an approved invite or DM through the gateway (the LinkedIn mutex, caps and breaker apply). */
export async function sendLinkedInStep(messageId: string, deps: OutreachDeps) {
  const [msg] = await getDb().select().from(outreachMessages).where(eq(outreachMessages.id, messageId)).limit(1);
  if (msg?.status !== "scheduled") return { status: "skipped", reason: msg?.status ?? "gone" };
  const c = await context(msg.threadId);
  if (!deps.linkedin || !c.contact.linkedinUrl) return { status: "skipped", reason: "no LinkedIn session or profile" };
  if (c.contact.doNotContact || c.thread.status !== "active") {
    await cancelThread(c.thread.id, "contact opted out or thread closed");
    return { status: "cancelled" };
  }
  const r =
    msg.kind === "li_invite"
      ? await sendInvite(deps.linkedin, {
          contactId: c.contact.id,
          profileUrl: c.contact.linkedinUrl,
          note: msg.body || null,
          approvalId: msg.approvalId,
          messageId: msg.id,
        })
      : await sendMessage(deps.linkedin, {
          contactId: c.contact.id,
          threadId: c.thread.id,
          step: msg.step,
          profileUrl: c.contact.linkedinUrl,
          text: msg.body,
          approvalId: msg.approvalId,
          messageId: msg.id,
        });
  if (r.status === "performed") {
    await getDb()
      .update(outreachMessages)
      .set({ status: "sent", sentAt: new Date(), error: r.dryRun ? "dry run" : null })
      .where(eq(outreachMessages.id, msg.id));
    if (!r.dryRun) {
      if (msg.kind === "li_invite")
        await getDb()
          .update(outreachThreads)
          .set({ inviteStatus: "pending", inviteSentAt: new Date() })
          .where(eq(outreachThreads.id, c.thread.id));
      await getDb().update(contacts).set({ lastContactedAt: new Date() }).where(eq(contacts.id, c.contact.id));
    }
    return { status: r.dryRun ? "dry_run" : "sent" };
  }
  if (r.status === "blocked") {
    await getDb()
      .update(outreachMessages)
      .set({ error: `${r.reason}: ${r.detail}` })
      .where(eq(outreachMessages.id, msg.id));
    if (r.retryAt)
      await enqueue(
        "browser",
        { task: "li.send", messageId },
        {
          startAfter: Math.max(60, Math.round((r.retryAt.getTime() - Date.now()) / 1000)),
          singletonKey: `li:${msg.id}:${r.retryAt.getTime()}`,
        },
      );
    return { status: "blocked", reason: r.reason };
  }
  if (r.status === "failed")
    await getDb()
      .update(outreachMessages)
      .set({ status: "failed", error: r.error })
      .where(eq(outreachMessages.id, msg.id));
  return { status: r.status };
}

/**
 * `outreach.followups` (every 30 min): email follow-ups at +4 and +10 days (≤ 2 per thread) when nobody replied;
 * LinkedIn: DM after an invite is accepted, withdraw invites pending > 21 days.
 */
export async function followupSweep(
  deps: OutreachDeps,
  opts: { channels?: ("email" | "linkedin")[]; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const channels = opts.channels ?? ["email", "linkedin"];
  const out = { followups: 0, accepted: 0, withdrawn: 0 };
  const threads = await getDb().select().from(outreachThreads).where(eq(outreachThreads.status, "active"));
  for (const t of threads) {
    const msgs = (await getDb().select().from(outreachMessages).where(eq(outreachMessages.threadId, t.id))).sort(
      (a, b) => a.step - b.step,
    );
    const last = msgs.at(-1);
    if (!last) continue;
    if (!channels.includes(t.channel as "email" | "linkedin")) continue;
    if (t.channel === "email") {
      if (last.status !== "sent" || !last.sentAt || last.step >= 3) continue;
      const days = last.step === 1 ? 4 : 6; // +4 and +10 days from the first email
      if (now.getTime() - last.sentAt.getTime() < days * 86_400_000) continue;
      if (await draftOutreach(t.id, last.step + 1, "email_followup")) out.followups++;
    } else if (t.inviteStatus === "pending" && deps.linkedin) {
      const [contact] = await getDb().select().from(contacts).where(eq(contacts.id, t.contactId)).limit(1);
      if (!contact?.linkedinUrl) continue;
      const state = await connectionState(deps.linkedin, contact.linkedinUrl, contact.id).catch(() => null);
      if (state === "accepted") {
        await getDb().update(outreachThreads).set({ inviteStatus: "accepted" }).where(eq(outreachThreads.id, t.id));
        if (await draftOutreach(t.id, last.step + 1, "li_dm")) out.accepted++;
      } else if (state === "pending" && t.inviteSentAt && now.getTime() - t.inviteSentAt.getTime() > 21 * 86_400_000) {
        const r = await withdrawInvite(deps.linkedin, { contactId: contact.id, profileUrl: contact.linkedinUrl });
        if (r.status === "performed") {
          await getDb()
            .update(outreachThreads)
            .set({ inviteStatus: "withdrawn", status: "closed" })
            .where(eq(outreachThreads.id, t.id));
          out.withdrawn++;
        }
      }
    }
  }
  return out;
}

/**
 * After an application is submitted: contacts were found (A10), then the first touch per chosen contact. Verified
 * email first; LinkedIn invite when there's a profile and a session; a guessed email only with an MX record.
 */
export async function startOutreach(applicationId: string, contactIds: string[], opts: { linkedinReady: boolean }) {
  const created: string[] = [];
  for (const id of contactIds) {
    const [c] = await getDb().select().from(contacts).where(eq(contacts.id, id)).limit(1);
    if (!c || c.doNotContact) continue;
    const useEmail =
      c.email &&
      (c.emailStatus === "verified" || (c.emailStatus === "guessed" && !(opts.linkedinReady && c.linkedinUrl)));
    if (useEmail) {
      const t = await ensureThread(c.id, applicationId, "email");
      const m = await draftOutreach(t.id, 1, "email_cold");
      if (m) created.push(m.id);
    } else if (opts.linkedinReady && c.linkedinUrl) {
      const t = await ensureThread(c.id, applicationId, "linkedin");
      const m = await draftOutreach(t.id, 1, "li_invite");
      if (m) created.push(m.id);
    }
  }
  return created;
}

// ---------------------------------------------------------------------------------------------------------------
// Replies (A12 effects): cancel follow-ups on any reply or rejection; opt-outs become do-not-contact.

addEntityLinker(
  async (email) => {
    const [t] = await getDb()
      .select({ id: outreachThreads.id })
      .from(outreachThreads)
      .where(eq(outreachThreads.gmailThreadId, email.threadId))
      .limit(1);
    return t && email.direction === "in" ? { kind: "outreach_thread", id: t.id } : null;
  },
  { first: true },
);

async function threadFor(link: { kind: string; id: string } | null) {
  if (link?.kind !== "outreach_thread") return null;
  const [t] = await getDb().select().from(outreachThreads).where(eq(outreachThreads.id, link.id)).limit(1);
  return t ?? null;
}

onTriaged(
  ["reply_positive", "reply_neutral", "reply_negative", "referral_offer", "interview_invite", "assessment"],
  async (email, c, link) => {
    const t = await threadFor(link);
    if (!t) return;
    const n = await cancelThread(t.id, `the contact replied (${c.category})`, "replied");
    if (c.category === "reply_negative" || c.doNotContact) {
      await getDb()
        .update(contacts)
        .set({ doNotContact: c.doNotContact || /no thanks|unsubscribe|remove me|not interested/i.test(email.bodyText) })
        .where(eq(contacts.id, t.contactId));
      const others = await getDb()
        .select()
        .from(outreachThreads)
        .where(and(eq(outreachThreads.contactId, t.contactId), eq(outreachThreads.status, "active")));
      for (const o of others) await cancelThread(o.id, "do not contact");
    }
    if (t.applicationId)
      await addApplicationEvent(t.applicationId, "outreach_reply", { category: c.category, cancelled: n });
  },
);

onTriaged("rejection", async (_email, _c, link) => {
  const appId = link?.kind === "application" ? link.id : null;
  if (!appId) return;
  const threads = await getDb()
    .select()
    .from(outreachThreads)
    .where(and(eq(outreachThreads.applicationId, appId), eq(outreachThreads.status, "active")));
  for (const t of threads) await cancelThread(t.id, "the application was rejected");
});
