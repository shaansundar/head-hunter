import { env, startOfDayIST } from "@hh/core";
import {
  approvals,
  companies,
  decideAndApply,
  eq,
  getApproval,
  getDb,
  getPool,
  getSetting,
  humanTasks,
  inArray,
  jobPostings,
  resolveAndResume,
  setPaused,
  settings,
  subscribe,
} from "@hh/db";
import { createTelegramBot, keychain, SECRET_NAMES, type TelegramDeps } from "@hh/integrations";
import type { Bot } from "grammy";

let bot: Bot | null = null;
let unsubscribe: (() => Promise<void>) | null = null;

export function telegramBot(): Bot | null {
  return bot;
}

/** Tests inject a bot whose API transport is captured. */
export function setTelegramBotForTests(b: Bot | null) {
  bot = b;
}

export function ownerChatId(): string | null {
  return keychain.get(SECRET_NAMES.telegramChatId);
}

async function count(sql: string, args: unknown[] = []) {
  return (await getPool().query<{ n: number }>(sql, args)).rows[0]?.n ?? 0;
}

export const telegramDeps: TelegramDeps = {
  async status() {
    const paused = await getSetting("global_pause");
    const [beat] = await getDb().select().from(settings).where(eq(settings.key, "worker.heartbeat")).limit(1);
    const since = startOfDayIST();
    const spend =
      (
        await getPool().query<{ s: number }>(
          "select coalesce(sum(cost_usd),0)::float as s from agent_runs where started_at >= $1",
          [since],
        )
      ).rows[0]?.s ?? 0;
    return [
      paused ? "PAUSED (kill switch on)" : "Running",
      `Worker heartbeat: ${(beat?.value as { at?: string } | undefined)?.at ?? "none"}`,
      `Approvals waiting: ${await count("select count(*)::int as n from approvals where status = 'pending'")}`,
      `Tasks for you: ${await count("select count(*)::int as n from human_tasks where status in ('open','notified')")}`,
      `Dry-run lock: ${env().HH_DRY_RUN ? "on" : "off"}`,
      `Claude spend today: $${spend.toFixed(2)}`,
    ].join("\n");
  },
  async today() {
    const since = startOfDayIST();
    return [
      `Today (IST):`,
      `- performed actions: ${await count("select count(*)::int as n from action_log where status = 'performed' and at >= $1", [since])}`,
      `- new tier-A matches: ${await count("select count(*)::int as n from matches where tier = 'A' and updated_at >= $1", [since])}`,
      `- emails triaged: ${await count("select count(*)::int as n from emails where processed_at >= $1 and classification not in ('out_of_scope','sent')", [since])}`,
      `- postings found: ${await count("select count(*)::int as n from job_postings where first_seen_at >= $1", [since])}`,
    ].join("\n");
  },
  async caps() {
    const c = await getSetting("caps");
    const since = startOfDayIST();
    const n = (t: string) =>
      count("select count(*)::int as n from action_log where action_type = $1 and status = 'performed' and at >= $2", [
        t,
        since,
      ]);
    return [
      `Applications ${await n("application.submit")}/${c.apply.daily}`,
      `LinkedIn invites ${await n("linkedin.invite")}/${c.linkedin_invite.daily}`,
      `LinkedIn messages ${await n("linkedin.message")}/${c.linkedin_dm.daily}`,
      `Cold emails ${await n("email.send_cold")}/${c.email_cold.daily}`,
      `Follow-ups ${await n("email.send_followup")}/${c.email_followup.daily}`,
    ].join("\n");
  },
  async pending() {
    const a = await getDb()
      .select({ id: approvals.id, title: approvals.title })
      .from(approvals)
      .where(eq(approvals.status, "pending"))
      .limit(20);
    const t = await getDb()
      .select({ id: humanTasks.id, title: humanTasks.prompt })
      .from(humanTasks)
      .where(inArray(humanTasks.status, ["open", "notified"]))
      .limit(20);
    return { approvals: a, tasks: t.map((x) => ({ id: x.id, title: x.title.slice(0, 80) })) };
  },
  setPaused: (p) => setPaused(p),
  async decide(approvalId, d) {
    try {
      const a = await decideAndApply(approvalId, {
        status: d.status,
        via: "telegram",
        reasonChip: d.reasonChip ?? null,
      });
      if (d.skipCompany && a.entityRef?.kind === "posting") {
        const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, a.entityRef.id)).limit(1);
        if (p?.companyId)
          await getDb().update(companies).set({ blocklisted: true }).where(eq(companies.id, p.companyId));
        return `Rejected and ${p?.companyName ?? "the company"} skipped.`;
      }
      return `${d.status === "approved" ? "Approved" : "Rejected"}: ${a.title}`;
    } catch (e) {
      return (e as Error).message;
    }
  },
  async answerTask(taskId, answer) {
    try {
      const t = await resolveAndResume(taskId, answer);
      return `Thanks, answered: ${t.prompt.slice(0, 60)}`;
    } catch (e) {
      return (e as Error).message;
    }
  },
  async ack(site) {
    const { acknowledgeBreaker } = await import("@hh/agents");
    const b = await acknowledgeBreaker(site);
    if (!b) return `No breaker for ${site}.`;
    return b.tripped ? `${site} acknowledged; it resumes after ${b.until}.` : `${site} resumed.`;
  },
  async editApproval(approvalId, text) {
    const a = await getApproval(approvalId);
    if (!a) return "Approval not found.";
    try {
      await decideAndApply(approvalId, { status: "approved", via: "telegram", edits: { text } });
      return `Approved with your edit: ${a.title}`;
    } catch (e) {
      return (e as Error).message;
    }
  },
};

/**
 * Keeps Telegram in step with decisions made anywhere: when an approval or task is settled (dashboard, Telegram,
 * expiry), its cards lose their buttons and get a one-line outcome reply.
 */
export async function settleCards(
  b: Bot,
  chatId: string,
  ref: { approvalId?: string; humanTaskId?: string },
  outcome: string | null,
) {
  const key = ref.approvalId ? "approvalId" : "humanTaskId";
  const id = ref.approvalId ?? ref.humanTaskId;
  const { rows } = await getPool().query<{ id: string; external_id: string }>(
    `select id, external_id from notifications where channel = 'telegram' and payload->>'${key}' = $1 and status = 'sent' and external_id is not null`,
    [id],
  );
  for (const r of rows) {
    const messageId = Number(r.external_id);
    await b.api.editMessageReplyMarkup(chatId, messageId).catch(() => {});
    if (outcome)
      await b.api
        .sendMessage(chatId, outcome, {
          reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
        })
        .catch(() => {});
    await getPool().query("update notifications set status = 'settled', updated_at = now() where id = $1", [r.id]);
  }
  return rows.length;
}

/** Starts long polling when a bot token and the owner's chat id are configured. */
export async function startTelegram(log: {
  info: (o: object, m: string) => void;
  warn: (o: object, m: string) => void;
}) {
  if (env().HH_TELEGRAM_DISABLED) return;
  const token = keychain.get(SECRET_NAMES.telegramToken);
  const chatId = ownerChatId();
  if (!token || !chatId) {
    log.info({}, "telegram not configured (pnpm hh telegram:link)");
    return;
  }
  bot = createTelegramBot({ token, chatId, deps: telegramDeps });
  const b = bot;
  unsubscribe = await subscribe(async (e) => {
    if (e.type === "approval.decided" && typeof e.id === "string") {
      // Decisions made in Telegram already got a reply there; only strip the buttons.
      const outcome =
        e.via === "telegram"
          ? null
          : `${String(e.status).replace(/^\w/, (c) => c.toUpperCase())}${typeof e.via === "string" ? ` on the ${e.via}` : ""}.`;
      await settleCards(b, chatId, { approvalId: e.id }, outcome);
    } else if (
      e.type === "human_task.changed" &&
      typeof e.id === "string" &&
      e.status !== "open" &&
      e.status !== "notified"
    ) {
      await settleCards(b, chatId, { humanTaskId: e.id }, `Task ${String(e.status)}.`);
    }
  });
  void bot
    .start({ drop_pending_updates: true, onStart: (info) => log.info({ bot: info.username }, "telegram bot polling") })
    .catch((e) => log.warn({ err: String(e) }, "telegram polling stopped"));
}

export async function stopTelegram() {
  await unsubscribe?.().catch(() => {});
  unsubscribe = null;
  await bot?.stop().catch(() => {});
  bot = null;
}
