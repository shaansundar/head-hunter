import { sendDigest, triageEmail } from "@hh/agents";
import { GmailSignedOutError, gmailClient } from "@hh/browser";
import { env } from "@hh/core";
import {
  approvals,
  eq,
  expireApprovals,
  expireOverdueTasks,
  getArtifact,
  getDb,
  getNotification,
  getSetting,
  humanTasks,
  notifications,
  notify,
} from "@hh/db";
import { sendCard, syncGmail } from "@hh/integrations";
import { llmAvailable } from "@hh/llm";
import { register } from "../registry";
import { ownerChatId, telegramBot } from "../telegram";

/** Delivers a notification to Telegram (approval cards, human tasks, alerts, digest summaries). */
register<{ notificationId: string; channel: "telegram" }>("notify", async (data, ctx) => {
  const n = await getNotification(data.notificationId);
  const bot = telegramBot();
  const chatId = ownerChatId();
  if (!n || !bot || !chatId) return { skipped: "telegram not running" };
  const p = n.payload as {
    body?: string;
    approvalId?: string | null;
    humanTaskId?: string | null;
    attachments?: string[];
    link?: string | null;
  };
  let kind: "application" | "outreach" | "track" | "other" = "other";
  let options: string[] | undefined;
  let freeText = false;
  if (p.approvalId) {
    const [a] = await getDb().select().from(approvals).where(eq(approvals.id, p.approvalId)).limit(1);
    if (a?.status !== "pending") return { skipped: "approval no longer pending" };
    kind = (["application", "outreach", "track"].includes(a.kind) ? a.kind : "other") as typeof kind;
  }
  if (p.humanTaskId) {
    const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.id, p.humanTaskId)).limit(1);
    const w = (t?.widget ?? null) as { type?: string; options?: { label: string }[] } | null;
    if (w?.type === "single_select") options = (w.options ?? []).map((o) => o.label);
    freeText = !options;
  }
  const pdf = p.attachments?.[0] ? await getArtifact(p.attachments[0]) : null;
  const messageId = await sendCard(bot, chatId, {
    kind,
    approvalId: p.approvalId ?? undefined,
    humanTaskId: p.humanTaskId ?? undefined,
    title: n.title,
    body: p.body ?? "",
    link: p.link ?? `${env().HH_WEB_URL}/inbox`,
    options,
    freeText,
    pdfPath: pdf?.mime === "application/pdf" ? pdf.path : null,
  });
  await getDb()
    .insert(notifications)
    .values({
      channel: "telegram",
      kind: n.kind,
      title: n.title,
      payload: { sourceId: n.id, approvalId: p.approvalId ?? null, humanTaskId: p.humanTaskId ?? null },
      status: "sent",
      externalId: String(messageId),
      sentAt: new Date(),
    });
  ctx.log.info({ notificationId: n.id, messageId }, "telegram sent");
  return { messageId };
});

register("gmail.sync", async (_d, ctx) => {
  const api = await gmailClient();
  if (!api) return { skipped: "gmail not set up (pnpm hh browser:login gmail)" };
  let res: Awaited<ReturnType<typeof syncGmail>>;
  try {
    res = await syncGmail(api);
  } catch (e) {
    // The session is marked expired and a sign-in task is open: stop retrying until the owner signs in again.
    if (e instanceof GmailSignedOutError) return { skipped: "gmail signed out" };
    throw e;
  }
  for (const id of res.toTriage)
    await (await import("@hh/db")).enqueue("inbox.triage", { emailId: id }, { singletonKey: `triage:${id}` });
  ctx.log.info({ fetched: res.fetched, triage: res.toTriage.length }, "gmail synced");
  return res;
});

register<{ emailId: string }>("inbox.triage", async (data) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const res = await triageEmail(data.emailId, await gmailClient());
  if (res.status === "failed" && res.retryable) throw new Error(res.error ?? "retryable");
  return { status: res.status, link: res.link };
});

register("digest.daily", async (_d, ctx) => {
  const cfg = await getSetting("notifications");
  const res = await sendDigest({
    gateway: ctx.gateway,
    gmail: cfg.digestEmail ? await gmailClient() : null,
    webUrl: env().HH_WEB_URL,
  });
  ctx.log.info({ email: res.email ? "sent" : "skipped" }, "digest");
  return { ok: true };
});

/** Expires overdue human tasks and approvals; reschedules what they blocked when needed. */
register("human_task.expire", async (_d, ctx) => {
  const expired = await expireOverdueTasks();
  for (const t of expired) {
    await notify({
      kind: "alert",
      title: `Expired: ${t.prompt.slice(0, 80)}`,
      body: "No answer in time; the blocked step was abandoned and will be rescheduled.",
      priority: "normal",
    });
  }
  const approvalsExpired = await expireApprovals();
  if (expired.length || approvalsExpired)
    ctx.log.info({ tasks: expired.length, approvals: approvalsExpired }, "expired");
  return { tasks: expired.length, approvals: approvalsExpired };
});
