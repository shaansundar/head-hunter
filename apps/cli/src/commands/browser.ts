import type { Command } from "commander";
import { registerDoctorCheck } from "./doctor";

function printGmailDiagnosis(d: {
  account: string;
  locale: string | null;
  recentThreads: number;
  rowsWithMessageIds: number;
  afterSearchThreads: number;
  sourceReadable: boolean | null;
  sourceHasMessageId: boolean | null;
}) {
  const mark = (ok: boolean | null) => (ok === null ? "-" : ok ? "✓" : "✗");
  console.log(`Gmail screen check (${d.account}, language ${d.locale ?? "unknown"})`);
  if (d.locale && !d.locale.toLowerCase().startsWith("en"))
    console.log("  ! Gmail's display language isn't English: sending looks for English button labels as a fallback");
  console.log(`  ${mark(d.recentThreads > 0)} conversations from the last 2 days found: ${d.recentThreads}`);
  console.log(`  ${mark(d.rowsWithMessageIds === d.recentThreads)} with message ids: ${d.rowsWithMessageIds}`);
  console.log(
    `  ${mark(d.afterSearchThreads > 0 || d.recentThreads === 0)} found by time cursor: ${d.afterSearchThreads}`,
  );
  console.log(`  ${mark(d.sourceReadable)} original message readable`);
  console.log(`  ${mark(d.sourceHasMessageId)} Message-ID header present`);
}

export function registerBrowser(program: Command) {
  program
    .command("browser:login <site>")
    .description(
      "Open the Headhunter Chrome profile on a site's sign-in page (linkedin, naukri, instahyre, cutshort, gmail, or a URL); close the window when done",
    )
    .action(async (site: string) => {
      const { PLAIN_LOGIN_SITES, SITE_LOGINS } = await import("@hh/agents");
      const { BrowserManager, browserGmail, detect, gmailAccount, launchPlainChrome, withProfileLock } = await import(
        "@hh/browser"
      );
      const { getSetting, setSetting } = await import("@hh/db");
      // Fail before Chrome opens if Postgres is down: the profile lock and the session status both live there.
      await getSetting("browser_sessions");
      const known = SITE_LOGINS[site];
      const loginUrl = known?.loginUrl ?? (/^https?:\/\//.test(site) ? site : null);
      if (!loginUrl)
        throw new Error(`unknown site "${site}": use linkedin, naukri, instahyre, cutshort, gmail or a full URL`);
      const key = known ? site : new URL(site).hostname;
      if (PLAIN_LOGIN_SITES.has(key)) {
        // Google refuses to sign in inside an automated browser: open the same profile in an ordinary Chrome window.
        await withProfileLock(async () => {
          const chrome = launchPlainChrome(loginUrl);
          console.log(
            `Sign in to ${key} in the Chrome window that opened. When you see your inbox, come back here and press Enter.`,
          );
          await new Promise<void>((resolve) => {
            process.stdin.resume();
            process.stdin.once("data", () => resolve());
            process.once("SIGINT", () => resolve());
            chrome.once("exit", () => resolve());
          });
          process.stdin.pause();
          if (chrome.exitCode === null) {
            chrome.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                chrome.kill("SIGKILL");
                resolve();
              }, 15_000);
              chrome.once("exit", () => {
                clearTimeout(t);
                resolve();
              });
            });
          }
        });
      }
      const b = new BrowserManager({ headless: false });
      let ok = false;
      let account: string | null = null;
      try {
        if (!PLAIN_LOGIN_SITES.has(key)) {
          const page = await b.page();
          await page.goto(loginUrl);
          console.log(`Sign in to ${key} in the Chrome window, then close that window (or press Ctrl+C here).`);
          await new Promise<void>((resolve) => {
            page.on("close", () => resolve());
            process.once("SIGINT", () => resolve());
          });
        }
        // Verify on a fresh page, through Playwright as the worker will use it.
        const check = await b.page();
        if (key === "gmail") {
          account = await gmailAccount(check);
          ok = !!account;
        } else {
          await check.goto(known?.checkUrl ?? loginUrl, { waitUntil: "domcontentloaded" });
          await check.waitForTimeout(1500);
          const d = await detect(check);
          ok = !d.loginWall && !d.checkpoint;
        }
        if (ok && key === "gmail") {
          // Read-only self-check of the Gmail screen: counts only, nothing is opened, marked or sent.
          const d = await browserGmail({ browser: b }).diagnose();
          printGmailDiagnosis(d);
        }
      } catch (e) {
        console.log(`check failed: ${(e as Error).message}`);
        ok = ok && key !== "gmail";
      } finally {
        await b.close();
      }
      const sessions = await getSetting("browser_sessions");
      const now = new Date().toISOString();
      sessions[key] = {
        loginUrl,
        checkUrl: known?.checkUrl ?? loginUrl,
        status: ok ? "ok" : "unknown",
        lastOkAt: ok ? now : null,
        lastCheckAt: now,
        ...(account ? { account } : {}),
      };
      await setSetting("browser_sessions", sessions);
      console.log(
        ok
          ? key === "gmail"
            ? `gmail: signed in as ${account}. Headhunter reads and sends your email through this window now.`
            : `${key}: signed in. Logged-in sources and applications can use it now.`
          : `${key}: could not confirm the session; run this again if you weren't signed in.`,
      );
    });

  program
    .command("gmail:check")
    .description(
      "Check the Gmail screen in the Headhunter Chrome (read-only counts); --send-test also emails you twice (new + reply)",
    )
    .option(
      "--send-test",
      "send a test email to yourself and reply to it (through the gateway; needs HH_DRY_RUN=false)",
    )
    .action(async (opts: { sendTest?: boolean }) => {
      const { BrowserManager, browserGmail } = await import("@hh/browser");
      const { ActionGateway, env } = await import("@hh/core");
      const { PgGatewayStore } = await import("@hh/db");
      const { sendGmail } = await import("@hh/integrations");
      const b = new BrowserManager({ headless: false });
      try {
        const api = browserGmail({ browser: b });
        const d = await api.diagnose();
        printGmailDiagnosis(d);
        if (!opts.sendTest) return;
        const gateway = new ActionGateway({ store: new PgGatewayStore() });
        const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
        const subject = `Headhunter Gmail check ${stamp}`;
        const first = await gateway.execute({
          type: "email.send_self",
          idempotencyKey: `gmail-check:${stamp}:1`,
          target: { kind: "owner", id: d.account },
          meta: { recipientDomain: d.account.split("@")[1] },
          perform: async () => {
            const s = await sendGmail(api, {
              from: "",
              to: d.account,
              subject,
              text: `Test 1 of 2 from Headhunter (new message). Sent at ${stamp}.`,
            });
            return { result: s, externalId: s.gmailId };
          },
        });
        if (first.status !== "performed" || first.dryRun) {
          console.log(
            first.status === "performed"
              ? `Nothing was sent: dry-run is on (HH_DRY_RUN=${env().HH_DRY_RUN}, or the self_email channel). To send the two test emails to yourself, untick dry-run for self_email in Settings → "Channels: mode and dry-run", then run: HH_DRY_RUN=false pnpm hh gmail:check --send-test`
              : `test email not sent: ${JSON.stringify(first)}`,
          );
          return;
        }
        const sent = first.outcome.result as { gmailId: string; threadId: string; messageId: string };
        console.log(`✓ new message sent: thread ${sent.threadId}, Message-ID ${sent.messageId || "(none)"}`);
        const second = await gateway.execute({
          type: "email.send_self",
          idempotencyKey: `gmail-check:${stamp}:2`,
          target: { kind: "owner", id: d.account },
          meta: { recipientDomain: d.account.split("@")[1] },
          perform: async () => {
            const s = await sendGmail(
              api,
              {
                from: "",
                to: d.account,
                subject: `Re: ${subject}`,
                text: `Test 2 of 2 from Headhunter (a reply in the same conversation). Sent at ${stamp}.`,
                inReplyTo: sent.messageId || null,
              },
              sent.threadId,
            );
            return { result: s, externalId: s.gmailId };
          },
        });
        if (second.status === "performed") {
          const r = second.outcome.result as { threadId: string };
          console.log(
            r.threadId === sent.threadId
              ? "✓ reply sent in the same conversation"
              : `! reply sent but in conversation ${r.threadId}, not ${sent.threadId}`,
          );
        } else console.log(`reply not sent: ${JSON.stringify(second)}`);
      } finally {
        await b.close();
      }
    });

  registerDoctorCheck(async () => {
    const { getSetting } = await import("@hh/db");
    const sessions = await getSetting("browser_sessions").catch(() => ({}) as Record<string, { status: string }>);
    const list = Object.entries(sessions).map(([s, v]) => `${s}:${v.status}`);
    return [
      {
        name: "Browser sessions",
        ok: !list.some((x) => x.endsWith(":expired")),
        level: "optional" as const,
        detail: list.length ? list.join(", ") : "none yet",
        hint: "pnpm hh browser:login gmail|linkedin|naukri|instahyre|cutshort",
      },
    ];
  });
}
