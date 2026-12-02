import type { Bot } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramBot, sendCard, type TelegramDeps } from "./telegram";

const OWNER = 4242;
const botInfo = {
  id: 1,
  is_bot: true as const,
  first_name: "Headhunter",
  username: "hh_test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
} as unknown as NonNullable<Parameters<typeof createTelegramBot>[0]["botInfo"]>;

type Call = { method: string; payload: Record<string, any> };

/** Captures every Bot API call instead of sending it. */
function capture(bot: Bot): Call[] {
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    return {
      ok: true,
      result:
        method === "sendMessage" || method === "sendDocument"
          ? { message_id: calls.length, date: 0, chat: { id: OWNER, type: "private" } }
          : true,
    } as any;
  });
  return calls;
}

function deps(): TelegramDeps & { [k: string]: any } {
  return {
    status: vi.fn(async () => "Running"),
    today: vi.fn(async () => "Today"),
    caps: vi.fn(async () => "Applications 0/10"),
    pending: vi.fn(async () => ({ approvals: [{ id: "a", title: "Apply to Acme" }], tasks: [] })),
    setPaused: vi.fn(async () => {}),
    decide: vi.fn(async (_id, d) => `${d.status}`),
    answerTask: vi.fn(async () => "answered"),
    editApproval: vi.fn(async () => "edited"),
  };
}

let uid = 1;
const msg = (chatId: number, text: string, extra: Record<string, unknown> = {}) => ({
  update_id: uid++,
  message: {
    message_id: uid,
    date: 0,
    chat: { id: chatId, type: "private" as const, first_name: "x" },
    from: { id: chatId, is_bot: false, first_name: "x" },
    text,
    ...(text.startsWith("/")
      ? { entities: [{ type: "bot_command" as const, offset: 0, length: text.split(" ")[0]!.length }] }
      : {}),
    ...extra,
  },
});
const tap = (chatId: number, data: string) => ({
  update_id: uid++,
  callback_query: {
    id: `cb${uid}`,
    chat_instance: "ci",
    from: { id: chatId, is_bot: false, first_name: "x" },
    message: { message_id: 9, date: 0, chat: { id: chatId, type: "private" as const, first_name: "x" }, text: "card" },
    data,
  },
});

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";

describe("telegram bot", () => {
  let d: ReturnType<typeof deps>;
  let bot: Bot;
  let calls: Call[];
  beforeEach(() => {
    d = deps();
    bot = createTelegramBot({ token: "123:abc", chatId: String(OWNER), deps: d, botInfo });
    calls = capture(bot);
  });

  it("ignores every chat except the owner's", async () => {
    await bot.handleUpdate(msg(999, "/pause"));
    await bot.handleUpdate(tap(999, `ap:${ID}:a`));
    expect(d.setPaused).not.toHaveBeenCalled();
    expect(d.decide).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("runs the operator commands", async () => {
    await bot.handleUpdate(msg(OWNER, "/pause"));
    expect(d.setPaused).toHaveBeenCalledWith(true);
    await bot.handleUpdate(msg(OWNER, "/resume"));
    expect(d.setPaused).toHaveBeenLastCalledWith(false);
    for (const c of ["/status", "/today", "/caps", "/pending"]) await bot.handleUpdate(msg(OWNER, c));
    const texts = calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text as string);
    expect(texts).toEqual(expect.arrayContaining(["Running", "Today", "Applications 0/10"]));
    expect(texts.some((t) => t.includes("1 approvals waiting") && t.includes("Apply to Acme"))).toBe(true);
  });

  it("approves from a card, and rejects through reason chips", async () => {
    await bot.handleUpdate(tap(OWNER, `ap:${ID}:a`));
    expect(d.decide).toHaveBeenCalledWith(ID, { status: "approved" });
    await bot.handleUpdate(tap(OWNER, `ap:${ID}:r`));
    const chips = calls.find((c) => c.method === "sendMessage" && c.payload.text === "Why reject?");
    const buttons = chips!.payload.reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
    const seniority = buttons.find((b) => b.text === "seniority")!;
    await bot.handleUpdate(tap(OWNER, seniority.callback_data));
    expect(d.decide).toHaveBeenLastCalledWith(ID, { status: "rejected", reasonChip: "seniority" });
    await bot.handleUpdate(tap(OWNER, `ap:${ID}:s`));
    expect(d.decide).toHaveBeenLastCalledWith(ID, { status: "rejected", reasonChip: "company", skipCompany: true });
  });

  it("routes ForceReply answers to the right task or approval", async () => {
    await bot.handleUpdate(
      msg(OWNER, "6 years", {
        reply_to_message: {
          message_id: 3,
          date: 0,
          chat: { id: OWNER, type: "private", first_name: "x" },
          text: `How many years of Python?\n\nReply to this message to answer. [task:${ID}]`,
        },
      }),
    );
    expect(d.answerTask).toHaveBeenCalledWith(ID, { kind: "explain", text: "6 years" });
    await bot.handleUpdate(
      msg(OWNER, "Hi Priya, shorter note", {
        reply_to_message: {
          message_id: 4,
          date: 0,
          chat: { id: OWNER, type: "private", first_name: "x" },
          text: `Reply to this message with the new text. [edit:${ID}]`,
        },
      }),
    );
    expect(d.editApproval).toHaveBeenCalledWith(ID, "Hi Priya, shorter note");
    await bot.handleUpdate(tap(OWNER, `ht:${ID}:1`));
    expect(d.answerTask).toHaveBeenLastCalledWith(ID, { kind: "value", value: 1 });
  });

  it("sends approval cards with the right buttons and question cards with ForceReply", async () => {
    await sendCard(bot, String(OWNER), {
      kind: "application",
      approvalId: ID,
      title: "Apply: Acme",
      body: "Score 82",
      link: "https://acme.com/jobs/1",
    });
    await sendCard(bot, String(OWNER), {
      kind: "outreach",
      approvalId: ID,
      title: "Email Priya",
      body: "Hi",
      link: "http://127.0.0.1:3737/inbox",
    });
    await sendCard(bot, String(OWNER), {
      kind: "other",
      humanTaskId: ID,
      title: "Question",
      body: "Notice period?",
      freeText: true,
    });
    await sendCard(bot, String(OWNER), {
      kind: "other",
      humanTaskId: ID,
      title: "Pick one",
      body: "Relocate?",
      options: ["Yes", "No"],
    });
    const [app, out, q, sel] = calls.map((c) => c.payload);
    const labels = (p: any) => p.reply_markup.inline_keyboard.flat().map((b: { text: string }) => b.text);
    expect(labels(app)).toEqual(["Approve", "Reject", "Skip company", "Open"]);
    expect(labels(out)).toEqual(["Approve", "Reject", "Edit"]);
    expect(out!.text).toContain("Open on the Mac: http://127.0.0.1:3737/inbox");
    expect(q!.reply_markup).toEqual({ force_reply: true });
    expect(q!.text).toContain(`[task:${ID}]`);
    expect(labels(sel)).toEqual(["Yes", "No"]);
  });
});
