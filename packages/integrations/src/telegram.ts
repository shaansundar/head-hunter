import { Bot, InlineKeyboard, InputFile } from "grammy";

export const REASON_CHIPS = [
  "wrong role",
  "seniority",
  "company",
  "location",
  "comp",
  "already applied",
  "other",
] as const;

export interface PendingItem {
  id: string;
  title: string;
}

/** What the bot needs from the rest of the system (injected so it stays testable). */
export interface TelegramDeps {
  status(): Promise<string>;
  today(): Promise<string>;
  caps(): Promise<string>;
  pending(): Promise<{ approvals: PendingItem[]; tasks: PendingItem[] }>;
  setPaused(paused: boolean): Promise<void>;
  decide(
    approvalId: string,
    d: { status: "approved" | "rejected" | "skipped"; reasonChip?: string | null; skipCompany?: boolean },
  ): Promise<string>;
  answerTask(taskId: string, answer: unknown): Promise<string>;
  editApproval(approvalId: string, text: string): Promise<string>;
  /** Acknowledges a tripped circuit breaker (`/ack linkedin`). */
  ack?(site: string): Promise<string>;
}

export interface CardOptions {
  kind: "application" | "outreach" | "track" | "other";
  approvalId?: string;
  humanTaskId?: string;
  title: string;
  body: string;
  link?: string | null;
  /** single_select options for a question task */
  options?: string[];
  /** a text answer is expected (ForceReply) */
  freeText?: boolean;
  pdfPath?: string | null;
}

const TAG_TASK = /\[task:([0-9A-Z]{26})\]/;
const TAG_EDIT = /\[edit:([0-9A-Z]{26})\]/;

/**
 * The Headhunter bot (SPEC §14): long polling from the worker, answers only the owner's chat id, approval cards
 * with inline buttons, reason chips on reject, ForceReply questions, and the operator commands.
 */
export function createTelegramBot(opts: {
  token: string;
  chatId: string;
  deps: TelegramDeps;
  botInfo?: ConstructorParameters<typeof Bot>[1] extends infer O
    ? O extends { botInfo?: infer B }
      ? B
      : never
    : never;
}): Bot {
  const bot = new Bot(opts.token, opts.botInfo ? { botInfo: opts.botInfo } : {});
  const owner = String(opts.chatId);

  // Chat-ID lock: ignore everyone else entirely.
  bot.use(async (ctx, next) => {
    if (String(ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id ?? "") !== owner) return;
    await next();
  });

  bot.command("start", (ctx) =>
    ctx.reply("Headhunter is connected. Commands: /status /today /pending /caps /pause /resume /ack <site>"),
  );
  bot.command("status", async (ctx) => ctx.reply(await opts.deps.status()));
  bot.command("today", async (ctx) => ctx.reply(await opts.deps.today()));
  bot.command("caps", async (ctx) => ctx.reply(await opts.deps.caps()));
  bot.command("pause", async (ctx) => {
    await opts.deps.setPaused(true);
    await ctx.reply("Paused. Every outward action is blocked until /resume.");
  });
  bot.command("resume", async (ctx) => {
    await opts.deps.setPaused(false);
    await ctx.reply("Resumed.");
  });
  bot.command("ack", async (ctx) => {
    const site = String(ctx.match ?? "").trim() || "linkedin";
    await ctx.reply(opts.deps.ack ? await opts.deps.ack(site) : "Not available.");
  });
  bot.command("pending", async (ctx) => {
    const p = await opts.deps.pending();
    const lines = [
      `${p.approvals.length} approvals waiting`,
      ...p.approvals.slice(0, 10).map((a) => `- ${a.title}`),
      `${p.tasks.length} tasks for you`,
      ...p.tasks.slice(0, 10).map((t) => `- ${t.title}`),
    ];
    await ctx.reply(lines.join("\n"));
  });

  bot.on("callback_query:data", async (ctx) => {
    const [kind, id, arg] = ctx.callbackQuery.data.split(":");
    let reply = "";
    if (kind === "ap" && id) {
      if (arg === "a") reply = await opts.deps.decide(id, { status: "approved" });
      else if (arg === "s")
        reply = await opts.deps.decide(id, { status: "rejected", reasonChip: "company", skipCompany: true });
      else if (arg === "r") {
        const kb = new InlineKeyboard();
        REASON_CHIPS.forEach((c, i) => {
          kb.text(c, `rc:${id}:${i}`);
          if (i % 3 === 2) kb.row();
        });
        await ctx.answerCallbackQuery();
        await ctx.reply("Why reject?", { reply_markup: kb });
        return;
      } else if (arg === "e") {
        await ctx.answerCallbackQuery();
        await ctx.reply(`Reply to this message with the new text. [edit:${id}]`, {
          reply_markup: { force_reply: true },
        });
        return;
      }
    } else if (kind === "rc" && id) {
      reply = await opts.deps.decide(id, { status: "rejected", reasonChip: REASON_CHIPS[Number(arg)] ?? "other" });
    } else if (kind === "ht" && id) {
      reply = await opts.deps.answerTask(id, { kind: "value", value: Number(arg) });
    }
    await ctx.answerCallbackQuery({ text: reply.slice(0, 190) || "Done" });
    if (reply) await ctx.reply(reply);
  });

  // Replies to ForceReply prompts: answers to questions, or edited outreach text.
  bot.on("message:text", async (ctx) => {
    const parent = ctx.message.reply_to_message?.text ?? "";
    const task = parent.match(TAG_TASK);
    const edit = parent.match(TAG_EDIT);
    if (task?.[1]) await ctx.reply(await opts.deps.answerTask(task[1], { kind: "explain", text: ctx.message.text }));
    else if (edit?.[1]) await ctx.reply(await opts.deps.editApproval(edit[1], ctx.message.text));
    else if (!ctx.message.text.startsWith("/"))
      await ctx.reply("Reply to a question or card to answer it, or use /pending.");
  });

  bot.catch(() => {});
  return bot;
}

/** Sends a card: approval (Approve · Reject · Skip company · Open, or Edit for outreach) or a human task. */
export async function sendCard(bot: Bot, chatId: string, c: CardOptions): Promise<number> {
  let kb: InlineKeyboard | undefined;
  let text = `${c.title}\n\n${c.body}`.slice(0, 3900);
  let forceReply = false;
  if (c.approvalId) {
    kb = new InlineKeyboard().text("Approve", `ap:${c.approvalId}:a`).text("Reject", `ap:${c.approvalId}:r`);
    if (c.kind === "application") kb.text("Skip company", `ap:${c.approvalId}:s`);
    if (c.kind === "outreach") kb.text("Edit", `ap:${c.approvalId}:e`);
    if (c.link && /^https?:\/\//.test(c.link) && !/127\.0\.0\.1|localhost/.test(c.link)) kb.row().url("Open", c.link);
    else if (c.link) text += `\n\nOpen on the Mac: ${c.link}`;
  } else if (c.humanTaskId) {
    if (c.options?.length) {
      kb = new InlineKeyboard();
      c.options.forEach((o, i) => {
        kb!.text(o.slice(0, 40), `ht:${c.humanTaskId}:${i}`).row();
      });
    }
    if (c.freeText || !c.options?.length) {
      text += `\n\nReply to this message to answer. [task:${c.humanTaskId}]`;
      forceReply = !c.options?.length;
    }
  }
  const reply_markup = kb ?? (forceReply ? { force_reply: true as const } : undefined);
  if (c.pdfPath) {
    const m = await bot.api.sendDocument(chatId, new InputFile(c.pdfPath), {
      caption: text.slice(0, 1000),
      reply_markup,
    });
    return m.message_id;
  }
  const m = await bot.api.sendMessage(chatId, text, { reply_markup });
  return m.message_id;
}
