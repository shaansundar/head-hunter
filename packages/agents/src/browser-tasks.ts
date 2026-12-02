import { type BrowserManager, browser, detect, gmailAccount, loginTask } from "@hh/browser";
import {
  addApplicationEvent,
  eq,
  getApplication,
  getDb,
  getSetting,
  jobPostings,
  setApplicationStatus,
  setSetting,
  sources,
} from "@hh/db";
import { runSource } from "@hh/sources";

/** Where to sign in and what proves the session (SPEC §17). */
export const SITE_LOGINS: Record<string, { loginUrl: string; checkUrl: string }> = {
  linkedin: { loginUrl: "https://www.linkedin.com/login", checkUrl: "https://www.linkedin.com/feed/" },
  naukri: { loginUrl: "https://www.naukri.com/nlogin/login", checkUrl: "https://www.naukri.com/mnjuser/homepage" },
  instahyre: {
    loginUrl: "https://www.instahyre.com/login/",
    checkUrl: "https://www.instahyre.com/candidate/opportunities/",
  },
  cutshort: { loginUrl: "https://cutshort.io/login", checkUrl: "https://cutshort.io/profile" },
  // Gmail through its own screen (ADR 006). Google's sign-in opens in a plain Chrome window, see `hh browser:login`.
  gmail: {
    loginUrl:
      "https://accounts.google.com/ServiceLogin?service=mail&continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F",
    checkUrl: "https://mail.google.com/mail/u/0/",
  },
};

/** Sites whose sign-in opens in a plain (non-automated) Chrome window: Google refuses automated browsers. */
export const PLAIN_LOGIN_SITES = new Set(["gmail"]);

/** Daily: every logged-in site still has a valid session; an expired one opens a `login` task. */
export async function checkSessions(b: BrowserManager = browser()) {
  const sessions = await getSetting("browser_sessions");
  const out: Record<string, string> = {};
  for (const [site, s] of Object.entries(sessions)) {
    let account: string | null = null;
    const ok = await b
      .withPage(site, async (page) => {
        if (site === "gmail") {
          account = await gmailAccount(page, new URL(s.checkUrl).origin);
          return !!account;
        }
        await page.goto(s.checkUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await page.waitForTimeout(1500);
        const d = await detect(page);
        return !d.loginWall && !d.checkpoint && !/login|signin|sign-in|authwall/i.test(new URL(page.url()).pathname);
      })
      .catch(() => false);
    const now = new Date().toISOString();
    sessions[site] = {
      ...s,
      status: ok ? "ok" : "expired",
      lastCheckAt: now,
      lastOkAt: ok ? now : s.lastOkAt,
      ...(account ? { account } : {}),
    };
    out[site] = sessions[site]!.status;
    if (!ok && s.status === "ok") await loginTask(site);
  }
  await setSetting("browser_sessions", sessions);
  return out;
}

/** Portal check (ladder step 3) for account-based ATSs: the candidate home lists the application. */
export async function portalCheck(applicationId: string, b: BrowserManager = browser()) {
  const app = await getApplication(applicationId);
  if (app?.status !== "submitted") return { status: "done" };
  const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1);
  const home = p?.applyUrl ? p.applyUrl.replace(/\/job\/.*$/, "/userHome") : null;
  if (!home) return { status: "no portal" };
  const seen = await b
    .withPage(`portal:${new URL(home).hostname}`, async (page) => {
      await page.goto(home, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(2000);
      const body = page.locator("body");
      // biome-ignore lint/performance/useDomNodeTextContent: rendered text only (hidden content must not match)
      const rendered = await body.evaluate((el) => (el as HTMLElement).innerText).catch(() => "");
      const text = (rendered ?? "").toLowerCase();
      return (
        p!.title &&
        text.includes(p!.title.toLowerCase().slice(0, 30)) &&
        /submitted|under (consideration|review)|in review|application received/.test(text)
      );
    })
    .catch(() => false);
  if (seen) {
    await setApplicationStatus(app.id, "confirmed", {
      set: { confirmedAt: new Date(), confirmation: { ...(app.confirmation ?? {}), level: "portal" } },
      data: { via: "portal" },
    });
    return { status: "confirmed" };
  }
  await addApplicationEvent(app.id, "portal_unconfirmed", {});
  return { status: "not seen" };
}

/** Browser discovery (Naukri, Instahyre, Cutshort): render each search in the logged-in Chrome, then ingest. */
export async function discoverWithBrowser(sourceId: string, b: BrowserManager = browser()) {
  const [src] = await getDb().select().from(sources).where(eq(sources.id, sourceId)).limit(1);
  if (!src) return { status: "gone" };
  return b.withPage(src.type, async (page, pacer) =>
    runSource(sourceId, {
      render: async (url) => {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await pacer.dwell(page);
        await page.mouse.wheel(0, 2400).catch(() => {});
        await page.waitForTimeout(1500);
        const d = await detect(page);
        if (d.loginWall || d.captcha || d.checkpoint)
          throw new Error(`${src.type}: ${d.loginWall ? "signed out" : d.captcha ? "CAPTCHA" : "checkpoint"}`);
        return page.content();
      },
    }),
  );
}
