import { emails, eq, getDb, getPool, publish, settings } from "@hh/db";
import type { GmailApi } from "./client";
import { buildMime, extractBody, extractOtp, header, type OutgoingEmail, toBase64Url } from "./mime";

/** ATS and job-site sender domains whose mail is always in scope (confirmations, OTPs, rejections). */
export const ATS_SENDER_DOMAINS = [
  "greenhouse.io",
  "greenhouse-mail.io",
  "lever.co",
  "hire.lever.co",
  "ashbyhq.com",
  "myworkday.com",
  "workday.com",
  "smartrecruiters.com",
  "workablemail.com",
  "workable.com",
  "recruitee.com",
  "personio.de",
  "personio.com",
  "icims.com",
  "taleo.net",
  "successfactors.com",
  "linkedin.com",
  "naukri.com",
  "instahyre.com",
  "cutshort.io",
  "wellfound.com",
];

interface GmailState {
  email: string;
  historyId: string;
  lastSyncAt: string;
}

const STATE_KEY = "gmail.state";

async function loadState(): Promise<GmailState | null> {
  const [r] = await getDb().select().from(settings).where(eq(settings.key, STATE_KEY)).limit(1);
  return (r?.value as GmailState | undefined) ?? null;
}

async function saveState(s: GmailState) {
  await getDb()
    .insert(settings)
    .values({ key: STATE_KEY, value: s })
    .onConflictDoUpdate({ target: settings.key, set: { value: s, updatedAt: new Date() } });
}

export function senderDomain(from: string): string {
  return (from.match(/@([a-z0-9.-]+)/i)?.[1] ?? "").toLowerCase();
}

/** Whether a message is worth triaging (ATS mail, replies in our threads, known contacts/companies, OTPs). */
export async function inScope(m: {
  from: string;
  threadId: string;
  subject: string;
  bodyText: string;
  direction: string;
}): Promise<boolean> {
  if (m.direction === "out") return false;
  const d = senderDomain(m.from);
  if (ATS_SENDER_DOMAINS.some((a) => d === a || d.endsWith(`.${a}`))) return true;
  const pool = getPool();
  const ours = await pool.query<{ n: number }>(
    "select count(*)::int as n from emails where thread_id = $1 and direction = 'out'",
    [m.threadId],
  );
  if ((ours.rows[0]?.n ?? 0) > 0) return true;
  const hasContacts = (await pool.query<{ t: string | null }>("select to_regclass('public.contacts')::text as t"))
    .rows[0]?.t;
  if (hasContacts) {
    const c = await pool.query<{ n: number }>(
      "select count(*)::int as n from contacts where lower(email) = lower($1)",
      [m.from.match(/<([^>]+)>/)?.[1] ?? m.from],
    );
    if ((c.rows[0]?.n ?? 0) > 0) return true;
  }
  const co = await pool.query<{ n: number }>(
    "select count(*)::int as n from companies where domain is not null and ($1 = domain or $1 like '%.' || domain)",
    [d],
  );
  if ((co.rows[0]?.n ?? 0) > 0) return true;
  if (
    /\b(interview|application|applied|position|role|opportunity|recruit|hiring|offer|assessment|verification code|one-time)\b/i.test(
      `${m.subject} ${m.bodyText.slice(0, 500)}`,
    )
  )
    return true;
  return false;
}

/**
 * Gmail sync (SPEC §12): History API from the last historyId, falling back to the last 7 days. Stores messages in
 * `emails` (idempotent on gmail_id). Returns the ids of new in-scope inbound messages to triage.
 */
export async function syncGmail(
  api: GmailApi,
  opts: { initialWindow?: string } = {},
): Promise<{ fetched: number; toTriage: string[] }> {
  const prof = await api.profile();
  const state = await loadState();
  let ids: string[] = [];
  let historyId = prof.historyId;
  const h = state?.historyId ? await api.history(state.historyId) : null;
  if (h) {
    ids = h.addedIds;
    historyId = h.historyId;
  } else {
    ids = (
      await api.listMessages({ query: `newer_than:${opts.initialWindow ?? "7d"} -in:chats`, maxResults: 200 })
    ).map((m) => m.id);
  }
  const toTriage: string[] = [];
  let fetched = 0;
  for (const id of ids) {
    const [exists] = await getDb().select({ id: emails.id }).from(emails).where(eq(emails.gmailId, id)).limit(1);
    if (exists) continue;
    const m = await api.getMessage(id);
    const from = header(m.payload, "From");
    const direction =
      m.labelIds.includes("SENT") || from.toLowerCase().includes(prof.email.toLowerCase()) ? "out" : "in";
    const bodyText = extractBody(m.payload).slice(0, 20_000);
    const row = {
      gmailId: m.id,
      threadId: m.threadId,
      direction,
      from,
      to: header(m.payload, "To"),
      subject: header(m.payload, "Subject"),
      snippet: m.snippet,
      bodyText,
      receivedAt: new Date(Number(m.internalDate)),
      labels: m.labelIds,
      extracted: { messageId: header(m.payload, "Message-ID"), inReplyTo: header(m.payload, "In-Reply-To") || null },
    };
    const [inserted] = await getDb()
      .insert(emails)
      .values(row)
      .onConflictDoNothing({ target: emails.gmailId })
      .returning({ id: emails.id });
    if (!inserted) continue;
    fetched++;
    if (await inScope({ ...row })) toTriage.push(inserted.id);
    else
      await getDb()
        .update(emails)
        .set({ classification: direction === "out" ? "sent" : "out_of_scope", processedAt: new Date() })
        .where(eq(emails.id, inserted.id));
  }
  await saveState({ email: prof.email, historyId, lastSyncAt: new Date().toISOString() });
  if (fetched) await publish({ type: "gmail.synced", fetched, toTriage: toTriage.length });
  return { fetched, toTriage };
}

/** Sends through Gmail (callers go through ActionGateway first) and records the sent message. */
export async function sendGmail(
  api: GmailApi,
  email: OutgoingEmail,
  threadId?: string | null,
): Promise<{ gmailId: string; threadId: string; messageId: string }> {
  const prof = await api.profile();
  let messageId = `<hh.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}@${prof.email.split("@")[1] ?? "localhost"}>`;
  let sent: { id: string; threadId: string };
  if (api.sendEmail) {
    // The Gmail screen composes and sends itself (ADR 006); Gmail assigns the Message-ID and threads the reply.
    const s = await api.sendEmail({ ...email, from: email.from || prof.email }, threadId);
    sent = { id: s.id, threadId: s.threadId };
    messageId = s.messageId || messageId;
  } else {
    const raw = toBase64Url(buildMime({ ...email, from: email.from || prof.email }, { messageId }));
    sent = await api.send(raw, threadId);
  }
  // The email is out: a failure to record it locally must not surface as a send failure (the gateway would free
  // the idempotency key and a retry would send it twice). Sync picks the message up later anyway.
  await getDb()
    .insert(emails)
    .values({
      gmailId: sent.id,
      threadId: sent.threadId,
      direction: "out",
      from: email.from || prof.email,
      to: email.to,
      subject: email.subject,
      snippet: email.text.slice(0, 160),
      bodyText: email.text,
      receivedAt: new Date(),
      labels: ["SENT"],
      classification: "sent",
      extracted: { messageId },
      processedAt: new Date(),
    })
    .onConflictDoNothing({ target: emails.gmailId })
    .catch((e) => console.error(`[gmail] sent ${sent.id} but could not record it: ${(e as Error).message}`));
  return { gmailId: sent.id, threadId: sent.threadId, messageId };
}

/** Labels a triaged message `Headhunter/<Category>` in Gmail. */
export async function labelMessage(api: GmailApi, gmailId: string, category: string) {
  const name = `Headhunter/${category.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`;
  const id = await api.ensureLabel(name);
  if (!id) return; // the backend can't label (the Gmail screen); the dashboard has the category anyway
  await api.modify(gmailId, [id]);
}

/**
 * `read_otp_email`: polls Gmail for a verification code or link from a sender (SPEC §10.3), newest first.
 */
export async function readOtpEmail(
  api: GmailApi,
  q: { senderHint: string; since: Date; timeoutMs?: number; pollMs?: number },
): Promise<{ code: string | null; link: string | null; gmailId: string } | null> {
  const deadline = Date.now() + (q.timeoutMs ?? 120_000);
  for (;;) {
    const list = await api.listMessages({ query: `from:(${q.senderHint}) newer_than:1d`, maxResults: 10 });
    for (const { id } of list) {
      const m = await api.getMessage(id);
      if (Number(m.internalDate) < q.since.getTime() - 60_000) continue;
      const otp = extractOtp(`${header(m.payload, "Subject")}\n${extractBody(m.payload)}`);
      if (otp.code || otp.link) return { ...otp, gmailId: m.id };
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, q.pollMs ?? 10_000));
  }
}
