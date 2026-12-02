import {
  approvals,
  closeDb,
  companies,
  createApproval,
  decideAndApply,
  eq,
  getApproval,
  getDb,
  getPool,
  jobPostings,
  listNotifications,
  notifications,
  openHumanTask,
  stopBoss,
  subscribe,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { createTelegramBot } from "@hh/integrations";
import type { Bot } from "grammy";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { workerContext } from "./context";
import "./handlers";
import { registered } from "./registry";
import { setTelegramBotForTests, settleCards, telegramDeps } from "./telegram";

const OWNER = "4242";
process.env.TELEGRAM_CHAT_ID = OWNER;

type Call = { method: string; payload: Record<string, any> };
function capturedBot(): { bot: Bot; calls: Call[] } {
  const bot = createTelegramBot({
    token: "1:x",
    chatId: OWNER,
    deps: telegramDeps,
    botInfo: { id: 1, is_bot: true, first_name: "hh", username: "hh_bot" } as never,
  });
  const calls: Call[] = [];
  bot.api.config.use(async (_p, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    return {
      ok: true,
      result: method.startsWith("send")
        ? { message_id: 500 + calls.length, date: 0, chat: { id: Number(OWNER), type: "private" } }
        : true,
    } as any;
  });
  return { bot, calls };
}

async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("worker: Telegram ⇄ dashboard", () => {
  beforeEach(async () => {
    await resetTestDb();
    setTelegramBotForTests(null);
  });
  afterAll(async () => {
    setTelegramBotForTests(null);
    await stopBoss();
    await closeDb();
  });

  it("delivers an approval card, and an approve tap updates the approval and publishes it to the dashboard", async () => {
    const { bot, calls } = capturedBot();
    setTelegramBotForTests(bot);
    const events: Record<string, unknown>[] = [];
    const off = await subscribe((e) => {
      events.push(e);
    });
    const a = await createApproval({
      kind: "application",
      title: "Apply: Acme · Data Engineer",
      entityRef: { kind: "posting", id: "p1" },
      payload: {},
      notify: { body: "Score 84" },
    });
    const [n] = await listNotifications();
    const notify = registered().get("notify")!;
    await notify({ notificationId: n!.id, channel: "telegram" }, workerContext(), {} as never);
    const card = calls.find((c) => c.method === "sendMessage")!;
    expect(card.payload.text).toContain("Apply: Acme · Data Engineer");
    const tg = await getDb().select().from(notifications).where(eq(notifications.channel, "telegram"));
    expect(tg[0]).toMatchObject({ status: "sent", externalId: "501", payload: { approvalId: a.id } });

    // Tap Approve in Telegram.
    const approve = card.payload.reply_markup.inline_keyboard
      .flat()
      .find((b: { text: string }) => b.text === "Approve");
    await bot.handleUpdate({
      update_id: 1,
      callback_query: {
        id: "cb",
        chat_instance: "c",
        from: { id: Number(OWNER), is_bot: false, first_name: "o" },
        message: {
          message_id: 501,
          date: 0,
          chat: { id: Number(OWNER), type: "private", first_name: "o" },
          text: "card",
        },
        data: approve.callback_data,
      },
    } as never);
    expect((await getApproval(a.id))!).toMatchObject({ status: "approved", decidedVia: "telegram" });
    // The dashboard's SSE stream receives the decision.
    await waitFor(() => events.find((e) => e.type === "approval.decided" && e.id === a.id) ?? undefined);
    await off();
  });

  it("strips the buttons from Telegram cards when the approval is decided on the dashboard", async () => {
    const { bot, calls } = capturedBot();
    const a = await createApproval({
      kind: "outreach",
      title: "Email Priya",
      entityRef: { kind: "contact", id: "c1" },
      payload: {},
      notify: false,
    });
    await getDb()
      .insert(notifications)
      .values({
        channel: "telegram",
        kind: "approval",
        title: "Email Priya",
        payload: { approvalId: a.id },
        status: "sent",
        externalId: "77",
      });
    await decideAndApply(a.id, { status: "rejected", via: "dashboard", reasonChip: "wrong role" });
    expect(await settleCards(bot, OWNER, { approvalId: a.id }, "Rejected on the dashboard.")).toBe(1);
    expect(calls[0]).toMatchObject({ method: "editMessageReplyMarkup", payload: { chat_id: OWNER, message_id: 77 } });
    expect(calls[1]).toMatchObject({
      method: "sendMessage",
      payload: { text: "Rejected on the dashboard.", reply_parameters: { message_id: 77 } },
    });
    // Settled once: a second decision event does nothing.
    expect(await settleCards(bot, OWNER, { approvalId: a.id }, "again")).toBe(0);
  });

  it("skip-company from Telegram rejects and blocklists the company; answers resume tasks; commands read real state", async () => {
    const [co] = await getDb()
      .insert(companies)
      .values({ name: "Globex", nameNorm: "globex", domain: "globex.com" })
      .returning();
    const [p] = await getDb()
      .insert(jobPostings)
      .values({
        companyId: co!.id,
        companyName: "Globex",
        title: "Analyst",
        titleNorm: "analyst",
        fingerprint: "globex-analyst",
      })
      .returning();
    const a = await createApproval({
      kind: "application",
      title: "Apply: Globex",
      entityRef: { kind: "posting", id: p!.id },
      payload: {},
      notify: false,
    });
    expect(await telegramDeps.decide(a.id, { status: "rejected", reasonChip: "company", skipCompany: true })).toContain(
      "Globex skipped",
    );
    const [c] = await getDb().select().from(companies).where(eq(companies.id, co!.id));
    expect(c!.blocklisted).toBe(true);
    expect((await getDb().select().from(approvals).where(eq(approvals.id, a.id)))[0]!.reasonChip).toBe("company");

    const t = await openHumanTask({
      kind: "question",
      prompt: "Notice period?",
      blockingJob: { agent: "applicant", runId: "r1", toolUseId: "tu1" },
    });
    expect(await telegramDeps.answerTask(t.id, { kind: "explain", text: "30 days" })).toContain("Thanks");
    const resumed = (await getPool().query("select data from pgboss.job where name = 'agent.resume'")).rows;
    expect(resumed).toHaveLength(1);

    expect(await telegramDeps.pending()).toMatchObject({ approvals: [], tasks: [] });
    await telegramDeps.setPaused(true);
    expect(await telegramDeps.status()).toContain("PAUSED");
    expect(await telegramDeps.caps()).toContain("Applications 0/10");
  });
});
