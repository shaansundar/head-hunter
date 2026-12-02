import { type BrowserManager, browser, captureEvidence, detect, type Page } from "@hh/browser";
import type { ActionGateway, GatewayResult } from "@hh/core";
import { getSetting, notify, publish, recordEvent, setSetting } from "@hh/db";

/** LinkedIn rules (SPEC §11.4): one action at a time under the `linkedin` mutex, human pacing, caps, a breaker. */
export interface LinkedInDeps {
  gateway: ActionGateway;
  browser?: BrowserManager;
  /** https://www.linkedin.com in production; the practice range's /linkedin in tests. */
  base?: string;
}

export class LinkedInBlockedError extends Error {
  constructor(readonly reason: string) {
    super(`LinkedIn blocked: ${reason}`);
  }
}

/** The LinkedIn session is signed out (raised instead of tripping the breaker where that's a plain sign-out). */
export class LinkedInSignedOutError extends LinkedInBlockedError {
  constructor() {
    super("signed out");
  }
}

const BANNERS =
  /invitation limit|weekly invitation limit|unusual activity|too many requests|you('|’)ve reached the|temporarily restricted/i;
export const BREAKER_HOURS = 72;
const FAIL_LIMIT = 3;

export function liUrl(base: string, path: string) {
  return `${base.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Opens the breaker for a site (72 h; does not auto-resume until the owner acknowledges). */
export async function tripBreaker(site: string, reason: string) {
  const breakers = await getSetting("breakers");
  const now = new Date();
  breakers[site] = {
    ...(breakers[site] ?? { consecutiveFailures: 0 }),
    tripped: true,
    reason,
    trippedAt: now.toISOString(),
    until: new Date(now.getTime() + BREAKER_HOURS * 3600_000).toISOString(),
    acknowledged: false,
  } as (typeof breakers)[string];
  await setSetting("breakers", breakers);
  await recordEvent({ entity: { kind: "breaker", id: site }, type: "tripped", data: { reason } });
  await publish({ type: "breaker", site, tripped: true, reason });
  // An incident demotes the site's channels from autopilot (SPEC §6.4).
  if (site === "linkedin") {
    const { demoteChannel } = await import("./autopilot");
    for (const ch of ["linkedin_invite", "linkedin_dm"] as const) await demoteChannel(ch, `breaker: ${reason}`);
  }
  await notify({
    kind: "alert",
    title: `${site} paused for ${BREAKER_HOURS} h`,
    body: `${reason}. Nothing will be sent on ${site} until you acknowledge it (dashboard Settings, Telegram /ack ${site}, or pnpm hh breaker:ack ${site}).`,
    priority: "high",
  });
}

/** The owner acknowledges a tripped breaker; it lets actions through again once its pause has elapsed. */
export async function acknowledgeBreaker(site: string) {
  const breakers = await getSetting("breakers");
  const b = breakers[site];
  if (!b) return null;
  const expired = b.until ? new Date(b.until).getTime() <= Date.now() : true;
  breakers[site] = expired
    ? { ...b, tripped: false, acknowledged: true, consecutiveFailures: 0, reason: null }
    : { ...b, acknowledged: true };
  await setSetting("breakers", breakers);
  await publish({ type: "breaker", site, tripped: breakers[site]!.tripped });
  return breakers[site];
}

async function recordFailure(site: string, reason: string) {
  const breakers = await getSetting("breakers");
  const b =
    breakers[site] ??
    ({
      tripped: false,
      reason: null,
      trippedAt: null,
      until: null,
      acknowledged: true,
      consecutiveFailures: 0,
    } as (typeof breakers)[string]);
  const n = (b.consecutiveFailures ?? 0) + 1;
  breakers[site] = { ...b, consecutiveFailures: n };
  await setSetting("breakers", breakers);
  if (n >= FAIL_LIMIT) await tripBreaker(site, `${n} consecutive failures (last: ${reason})`);
}

async function recordSuccess(site: string) {
  const breakers = await getSetting("breakers");
  const b = breakers[site];
  if (b?.consecutiveFailures) {
    breakers[site] = { ...b, consecutiveFailures: 0 };
    await setSetting("breakers", breakers);
  }
}

/** Checks the page for anything that must stop LinkedIn activity; trips the breaker and throws. */
export async function guardLinkedIn(page: Page, opts: { signedOutTrips?: boolean } = {}) {
  const d = await detect(page);
  if (opts.signedOutTrips === false && !d.checkpoint && (d.loginWall || /authwall|\/login|\/signup/.test(d.url)))
    throw new LinkedInSignedOutError();
  // biome-ignore lint/performance/useDomNodeTextContent: rendered text only (hidden banners must not trip the breaker)
  const body = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? "").catch(() => "");
  const reason = d.checkpoint
    ? `checkpoint (${new URL(d.url).pathname})`
    : d.loginWall || /authwall|\/login/.test(d.url)
      ? "signed out (authwall)"
      : d.captcha
        ? `CAPTCHA (${d.captcha})`
        : BANNERS.test(body)
          ? `banner: ${body.match(BANNERS)![0]}`
          : null;
  if (reason) {
    await captureEvidence(page, { label: `linkedin blocked: ${reason}`, fullPage: true });
    await tripBreaker("linkedin", reason);
    throw new LinkedInBlockedError(reason);
  }
}

export interface LiPerson {
  name: string;
  title: string | null;
  profileUrl: string;
  location?: string | null;
}

/** Runs one LinkedIn operation on the browser under the `linkedin` mutex, with breaker bookkeeping. */
async function onLinkedIn<T>(
  deps: LinkedInDeps,
  url: string,
  fn: (page: Page) => Promise<T>,
  opts: { signedOutTrips?: boolean } = {},
): Promise<T> {
  const b = deps.browser ?? browser();
  return b.withPage("linkedin", async (page, pacer) => {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(400);
      await guardLinkedIn(page, opts);
      await pacer.dwell(page);
      const out = await fn(page);
      await recordSuccess("linkedin");
      return out;
    } catch (e) {
      if (!(e instanceof LinkedInBlockedError)) await recordFailure("linkedin", (e as Error).message.slice(0, 160));
      throw e;
    }
  });
}

/**
 * Reads go through the gateway too (caps and the breaker). A read has no irreversible step, so dry runs read, and
 * every read is its own action (fresh state each time; caps still count them).
 */
async function read<T>(
  deps: LinkedInDeps,
  type: "linkedin.search" | "linkedin.profile_view",
  key: string,
  target: { kind: string; id: string },
  fn: () => Promise<T>,
  meta: { ownProfile?: boolean } = {},
): Promise<T | null> {
  const r: GatewayResult<T> = await deps.gateway.execute({
    type,
    idempotencyKey: `${key}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
    target,
    meta: { site: "linkedin", ...meta },
    perform: async () => ({ result: await fn() }),
    simulate: async () => ({ result: await fn() }),
  });
  if (r.status === "performed") return r.outcome.result ?? null;
  if (r.status === "blocked") throw new LinkedInBlockedError(`${r.reason}: ${r.detail}`);
  return null;
}

const abs = (base: string, href: string | null) => (href ? new URL(href, liUrl(base, "/")).toString() : "");

/** "Meet the hiring team" on a LinkedIn job page (SPEC §11.2 step 2). */
export async function hiringTeam(deps: LinkedInDeps, jobUrl: string): Promise<LiPerson[]> {
  const base = deps.base ?? "https://www.linkedin.com";
  return (
    (await read(deps, "linkedin.search", `li-job:${jobUrl}`, { kind: "url", id: jobUrl }, () =>
      onLinkedIn(deps, jobUrl, (page) =>
        page.$$eval(".hirer-card__hirer-information, [class*=hirer-card] [class*=hirer-information]", (cards) =>
          cards.map((c) => ({
            name: (c.querySelector("strong, [class*=name]")?.textContent ?? "").trim(),
            title: (c.querySelector("[class*=job-title], [class*=subtitle]")?.textContent ?? "").trim() || null,
            href: c.querySelector("a")?.getAttribute("href") ?? null,
          })),
        ),
      ).then((rows) =>
        rows
          .filter((r) => r.name && r.href)
          .map((r) => ({ name: r.name, title: r.title, profileUrl: abs(base, r.href) })),
      ),
    )) ?? []
  );
}

/** People search at a company by title patterns (SPEC §11.2 step 3). */
export async function peopleSearch(deps: LinkedInDeps, company: string, titles: string[]): Promise<LiPerson[]> {
  const base = deps.base ?? "https://www.linkedin.com";
  const q = `${titles.slice(0, 3).join(" OR ")} ${company}`;
  const url = liUrl(base, `/search/results/people/?keywords=${encodeURIComponent(q)}`);
  return (
    (await read(deps, "linkedin.search", `li-search:${q}`, { kind: "query", id: q }, () =>
      onLinkedIn(deps, url, (page) =>
        page.$$eval("li.entity-result, li.reusable-search__result-container, [data-chameleon-result-urn]", (rows) =>
          rows.map((r) => ({
            name: (r.querySelector("a span[aria-hidden=true], .entity-result__title-text a")?.textContent ?? "").trim(),
            title: (r.querySelector("[class*=primary-subtitle]")?.textContent ?? "").trim() || null,
            location: (r.querySelector("[class*=secondary-subtitle]")?.textContent ?? "").trim() || null,
            href: r.querySelector("a[href*='/in/']")?.getAttribute("href") ?? null,
          })),
        ),
      ).then((rows) =>
        rows
          .filter((r) => r.name && r.href)
          .map((r) => ({ name: r.name, title: r.title, location: r.location, profileUrl: abs(base, r.href) })),
      ),
    )) ?? []
  );
}

export type InviteState = "none" | "pending" | "accepted";

/** The connection state shown on a profile (Connect / Pending / Message). */
export async function connectionState(
  deps: LinkedInDeps,
  profileUrl: string,
  contactId: string,
): Promise<InviteState | null> {
  return read(deps, "linkedin.profile_view", `li-view:${contactId}`, { kind: "contact", id: contactId }, () =>
    onLinkedIn(deps, profileUrl, async (page) => {
      await page
        .getByRole("button")
        .first()
        .waitFor({ timeout: 8000 })
        .catch(() => {});
      if ((await page.getByRole("button", { name: /^pending/i }).count()) > 0) return "pending" as const;
      if ((await page.getByRole("button", { name: /^message/i }).count()) > 0) return "accepted" as const;
      return "none" as const;
    }),
  );
}

/** Sends an invitation (with a ≤ 300-char note, or none) through the gateway (SPEC §11.3). */
export async function sendInvite(
  deps: LinkedInDeps,
  args: {
    contactId: string;
    profileUrl: string;
    note: string | null;
    approvalId: string | null;
    messageId?: string;
    autopilotEligible?: boolean;
  },
) {
  const note = args.note?.trim() ? args.note.trim().slice(0, 300) : null;
  return deps.gateway.execute({
    type: "linkedin.invite",
    idempotencyKey: `li-invite:${args.contactId}`,
    // The approval is bound to the outreach message (SPEC §6.4 entity-bound approvals).
    target: args.messageId ? { kind: "outreach_message", id: args.messageId } : { kind: "contact", id: args.contactId },
    approvalId: args.approvalId,
    meta: { site: "linkedin", withNote: !!note, autopilotEligible: args.autopilotEligible },
    perform: () =>
      onLinkedIn(deps, args.profileUrl, async (page) => {
        await page
          .getByRole("button", { name: /^(connect|invite .* to connect)$/i })
          .first()
          .click();
        if (note) {
          await page.getByRole("button", { name: /^add a note$/i }).click();
          await page.getByRole("textbox", { name: /add a note/i }).fill(note);
          await page.getByRole("button", { name: /^(send|send invitation)$/i }).click();
        } else await page.getByRole("button", { name: /^send without a note$/i }).click();
        await page
          .getByRole("button", { name: /^pending/i })
          .first()
          .waitFor({ timeout: 10_000 });
        await guardLinkedIn(page);
        const shot = await captureEvidence(page, { label: "invite sent", meta: { contactId: args.contactId } });
        return { externalId: args.profileUrl, evidenceArtifactIds: shot ? [shot] : [] };
      }),
  });
}

/** A DM to a 1st-degree connection (after the invite was accepted). */
export async function sendMessage(
  deps: LinkedInDeps,
  args: {
    contactId: string;
    threadId: string;
    step: number;
    profileUrl: string;
    text: string;
    approvalId: string | null;
    messageId?: string;
    autopilotEligible?: boolean;
  },
) {
  return deps.gateway.execute({
    type: "linkedin.message",
    idempotencyKey: `li-dm:${args.threadId}:${args.step}`,
    target: args.messageId ? { kind: "outreach_message", id: args.messageId } : { kind: "contact", id: args.contactId },
    approvalId: args.approvalId,
    meta: { site: "linkedin", threadId: args.threadId, autopilotEligible: args.autopilotEligible },
    perform: () =>
      onLinkedIn(deps, args.profileUrl, async (page) => {
        await page
          .getByRole("button", { name: /^message/i })
          .first()
          .click();
        await page.getByRole("textbox", { name: /write a message/i }).fill(args.text);
        await page
          .getByRole("button", { name: /^send$/i })
          .last()
          .click();
        await page
          .getByText(/message sent/i)
          .first()
          .waitFor({ timeout: 10_000 })
          .catch(() => {});
        await guardLinkedIn(page);
        const shot = await captureEvidence(page, { label: "message sent", meta: { contactId: args.contactId } });
        return { externalId: args.profileUrl, evidenceArtifactIds: shot ? [shot] : [] };
      }),
  });
}

/** Withdraws a stale invitation (pending > 21 days, SPEC §11.4). */
export async function withdrawInvite(deps: LinkedInDeps, args: { contactId: string; profileUrl: string }) {
  return deps.gateway.execute({
    type: "linkedin.withdraw",
    idempotencyKey: `li-withdraw:${args.contactId}:${new Date().toISOString().slice(0, 10)}`,
    target: { kind: "contact", id: args.contactId },
    meta: { site: "linkedin", autopilotEligible: true },
    perform: () =>
      onLinkedIn(deps, args.profileUrl, async (page) => {
        page.once("dialog", (d) => void d.accept());
        await page
          .getByRole("button", { name: /^pending/i })
          .first()
          .click();
        const confirm = page.getByRole("button", { name: /^withdraw$/i });
        if ((await confirm.count()) > 0) await confirm.first().click();
        await page
          .getByRole("button", { name: /^(connect|invite .* to connect)$/i })
          .first()
          .waitFor({ timeout: 10_000 });
        return { externalId: args.profileUrl };
      }),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The owner's own profile (the profile questionnaire, ADR 007)

/** Pages of the owner's profile read for the questionnaire, after the profile itself. */
export const OWN_PROFILE_PAGES = [
  ["experience", "details/experience/"],
  ["education", "details/education/"],
  ["skills", "details/skills/"],
  ["certifications", "details/certifications/"],
  ["projects", "details/projects/"],
  ["languages", "details/languages/"],
  ["honors", "details/honors/"],
  ["contact info", "overlay/contact-info/"],
] as const;

const PAGE_TEXT_LIMIT = 25_000;

/** Expands "…see more" text, scrolls lazy sections in, and returns the page's main text (or the open dialog's). */
async function pageText(page: Page, dialog: boolean): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const grew = await page.evaluate(() => {
      const h = document.body.scrollHeight;
      window.scrollTo(0, h);
      return h;
    });
    await page.waitForTimeout(500);
    if ((await page.evaluate(() => document.body.scrollHeight)) === grew) break;
  }
  await page.evaluate(() => {
    for (const b of document.querySelectorAll("main button")) {
      const t = (b.textContent ?? "").trim().toLowerCase();
      if (/(…|\.\.\.)?\s*see more$/.test(t) && b.getAttribute("aria-expanded") !== "true") (b as HTMLElement).click();
    }
  });
  await page.waitForTimeout(300);
  const text = await page.evaluate((d) => {
    const el = d ? document.querySelector("[role=dialog]") : document.querySelector("main");
    // biome-ignore lint/performance/useDomNodeTextContent: rendered text only (no hidden markup), with its line breaks
    return ((el ?? document.body) as HTMLElement).innerText ?? "";
  }, dialog);
  return text
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, PAGE_TEXT_LIMIT);
}

/**
 * Reads the owner's own LinkedIn profile as text: the profile page (via /in/me/), then its detail pages. Each page is
 * a `linkedin.profile_view` through the gateway, flagged as the owner's own profile (not held to the read window;
 * caps and the breaker apply). Empty detail pages are left out. Returns null when the gateway didn't run the read.
 */
export async function readOwnProfile(
  deps: LinkedInDeps,
): Promise<{ profileUrl: string; sections: Record<string, string>; text: string } | null> {
  const base = deps.base ?? "https://www.linkedin.com";
  const target = { kind: "owner", id: "linkedin-profile" };
  // The gateway records a failed read and returns no result: keep the error to say why.
  let failure: Error | null = null;
  const first = await read(
    deps,
    "linkedin.profile_view",
    "li-self:profile",
    target,
    () =>
      onLinkedIn(
        deps,
        liUrl(base, "/in/me/"),
        async (page) => ({ url: page.url(), text: await pageText(page, false) }),
        // Signed out on our own profile is just a sign-out: no breaker trip (other LinkedIn work still trips it).
        { signedOutTrips: false },
      ).catch((e: Error) => {
        failure = e;
        throw e;
      }),
    { ownProfile: true },
  );
  if (failure) throw failure;
  if (!first) return null;
  const profileUrl = first.url.replace(/[?#].*$/, "").replace(/\/?$/, "/");
  const sections: Record<string, string> = { profile: first.text };
  for (const [name, path] of OWN_PROFILE_PAGES) {
    const text = await read(
      deps,
      "linkedin.profile_view",
      `li-self:${name}`,
      target,
      () => onLinkedIn(deps, `${profileUrl}${path}`, (page) => pageText(page, path.startsWith("overlay/"))),
      { ownProfile: true },
    );
    if (text && !/nothing to see for now|this page doesn.t exist|page not found/i.test(text.slice(0, 400)))
      sections[name] = text;
  }
  const text = Object.entries(sections)
    .map(([k, v]) => `## ${k}\n${v}`)
    .join("\n\n");
  return { profileUrl, sections, text };
}
