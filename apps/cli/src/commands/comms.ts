import { execFile } from "node:child_process";
import fs from "node:fs";
import type { Command } from "commander";
import { registerDoctorCheck } from "./doctor";

async function upsertCredential(name: string, account: string, kind: string, status: string) {
  const { credentialsIndex, getDb } = await import("@hh/db");
  await getDb()
    .insert(credentialsIndex)
    .values({ name, keychainService: "headhunter", keychainAccount: account, kind, status, lastVerifiedAt: new Date() })
    .onConflictDoUpdate({ target: credentialsIndex.name, set: { status, lastVerifiedAt: new Date() } });
}

export function registerComms(program: Command) {
  program
    .command("gmail:auth")
    .description(
      "Optional: use the Gmail API instead of the Gmail screen (needs a Google Cloud Desktop OAuth client; set the consent screen to 'In production' first)",
    )
    .option("--client <file>", "path to the Desktop-app OAuth client JSON from Google Cloud")
    .action(async (opts: { client?: string }) => {
      const { keychain, runGmailLoopbackAuth, SECRET_NAMES } = await import("@hh/integrations");
      if (opts.client) keychain.set(SECRET_NAMES.gmailClient, fs.readFileSync(opts.client, "utf8"));
      console.log("Opening the Google consent page… (scopes: gmail.modify, gmail.send)");
      const { email } = await runGmailLoopbackAuth((url) => {
        console.log(`If the browser does not open, visit:\n${url}`);
        execFile("open", [url]);
      });
      const { patchSetting } = await import("@hh/db");
      await patchSetting("owner", (o) => ({ ...o, email }));
      await upsertCredential("gmail", SECRET_NAMES.gmailToken, "oauth", "ok");
      console.log(
        `Gmail connected as ${email}. Reminder: a consent screen in "Testing" issues tokens that expire after 7 days.`,
      );
    });

  program
    .command("telegram:link")
    .description("Link the Telegram bot: stores the token and captures your chat id from a /start message")
    .option("--token <token>", "bot token from @BotFather (otherwise read from Keychain)")
    .action(async (opts: { token?: string }) => {
      const { keychain, SECRET_NAMES } = await import("@hh/integrations");
      if (opts.token) keychain.set(SECRET_NAMES.telegramToken, opts.token);
      const token = keychain.get(SECRET_NAMES.telegramToken);
      if (!token) throw new Error("no bot token: pass --token <token>");
      const api = (m: string, body?: object) =>
        fetch(`https://api.telegram.org/bot${token}/${m}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {}),
        }).then((r) => r.json() as Promise<{ ok: boolean; result: any }>);
      const me = await api("getMe");
      if (!me.ok) throw new Error("invalid bot token");
      console.log(`Send /start to @${me.result.username} from your Telegram account (waiting up to 2 minutes)…`);
      const deadline = Date.now() + 120_000;
      let offset = 0;
      while (Date.now() < deadline) {
        const u = await api("getUpdates", { offset, timeout: 20 });
        for (const upd of u.result ?? []) {
          offset = upd.update_id + 1;
          const msg = upd.message;
          if (msg?.text?.startsWith("/start")) {
            keychain.set(SECRET_NAMES.telegramChatId, String(msg.chat.id));
            await api("sendMessage", {
              chat_id: msg.chat.id,
              text: "Headhunter is linked to this chat. Only this chat can control it.",
            });
            await upsertCredential("telegram", SECRET_NAMES.telegramChatId, "bot", "ok");
            console.log(`Linked chat ${msg.chat.id}. Restart the worker to start the bot.`);
            return;
          }
        }
      }
      throw new Error("no /start message received");
    });

  program
    .command("digest")
    .description("Print today's digest (use --send to email it now through the gateway)")
    .option("--send", "send it now")
    .action(async (opts: { send?: boolean }) => {
      const { buildDigest, renderDigestText, sendDigest } = await import("@hh/agents");
      const { env, ActionGateway } = await import("@hh/core");
      if (!opts.send) {
        console.log(renderDigestText(await buildDigest(), env().HH_WEB_URL));
        return;
      }
      const { PgGatewayStore } = await import("@hh/db");
      const { BrowserManager, browserGmail, gmailMode } = await import("@hh/browser");
      const { realGmail } = await import("@hh/integrations");
      const mode = await gmailMode();
      // Browser Gmail needs the Headhunter Chrome profile: free only while the worker is stopped.
      const b = mode === "browser" ? new BrowserManager({ headless: false }) : null;
      try {
        const res = await sendDigest({
          gateway: new ActionGateway({ store: new PgGatewayStore() }),
          gmail: mode === "api" ? realGmail() : b ? browserGmail({ browser: b }) : null,
          webUrl: env().HH_WEB_URL,
        });
        console.log(res.email ?? "Gmail not set up: dashboard and Telegram only.");
      } finally {
        await b?.close();
      }
    });

  registerDoctorCheck(async () => {
    const { gmailConfigured, keychain, realGmail, SECRET_NAMES } = await import("@hh/integrations");
    const { getSetting } = await import("@hh/db");
    const out = [];
    const session = (await getSetting("browser_sessions"))["gmail"];
    if (gmailConfigured()) {
      try {
        const p = await realGmail().profile();
        out.push({
          name: "Gmail",
          ok: true,
          level: "optional" as const,
          detail: `Gmail API, connected as ${p.email} (consent screen must be "In production": Testing tokens expire in 7 days)`,
        });
      } catch (e) {
        out.push({
          name: "Gmail",
          ok: false,
          level: "optional" as const,
          detail: `Gmail API token rejected: ${(e as Error).message}`,
          hint: "pnpm hh gmail:auth (set the consent screen to In production), or use the browser: pnpm hh browser:login gmail",
        });
      }
    } else if (session) {
      // Not opened here (the worker holds the Chrome profile): the daily session check keeps this current.
      const ok = session.status !== "expired";
      out.push({
        name: "Gmail",
        ok,
        level: "optional" as const,
        detail: ok
          ? `through the browser as ${session.account ?? "(account unknown)"}, last confirmed ${session.lastOkAt?.slice(0, 16).replace("T", " ") ?? "never"}`
          : "browser session expired",
        hint: ok ? undefined : "pnpm hh browser:login gmail",
      });
    } else {
      out.push({
        name: "Gmail",
        ok: false,
        level: "optional" as const,
        detail: "not set up",
        hint: "pnpm hh browser:login gmail (sign in to Gmail in the Headhunter Chrome)",
      });
    }
    const tg = !!keychain.get(SECRET_NAMES.telegramToken) && !!keychain.get(SECRET_NAMES.telegramChatId);
    out.push({
      name: "Telegram",
      ok: tg,
      level: "optional" as const,
      detail: tg ? "bot token and chat id set" : "not linked",
      hint: "pnpm hh telegram:link --token <from @BotFather>",
    });
    return out;
  });
}
