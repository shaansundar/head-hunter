import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UncertainOutcomeError } from "@hh/core";
import { getSetting } from "@hh/db";
import { type GmailApi, type GmailPart, gmailConfigured, type OutgoingEmail, realGmail } from "@hh/integrations";
import type { Locator, Page } from "playwright";
import PostalMime from "postal-mime";
import { type BrowserManager, browser } from "./runtime";
import { expireSession } from "./sessions";

/**
 * Gmail through its own screen in the Headhunter Chrome (ADR 006): no Google Cloud project or OAuth client, just the
 * owner's Gmail session in the dedicated profile. It implements the same `GmailApi` as the Gmail API client:
 * - search: Gmail's search route (`#search/<query>`), reading the thread rows' ids from the list;
 * - read: the "download original" URL (`view=att`) fetched inside the Gmail tab, parsed with postal-mime;
 * - send: Gmail's compose window (new mail) or the Reply box of the conversation (follow-ups), confirmed by finding
 *   the message in Sent. Once Send is pressed, any doubt is an `UncertainOutcomeError`, so the gateway never retries
 *   a message that may have gone out;
 * - labels: not applied (the dashboard has the category).
 * Everything runs in one Gmail tab under the "gmail" mutex, so it can run beside a browser-queue task (an
 * application reading its one-time code needs exactly that).
 */

export const GMAIL_BASE = "https://mail.google.com";
const PAGE_SIZE = 50;
/** Gmail holds a sent message for its undo period (5 to 30 s): don't reload the page before it has passed. */
const UNDO_WINDOW_MS = 32_000;
/** Incremental syncs re-read this much before the cursor; messages already stored are skipped. */
const HISTORY_OVERLAP_S = 600;
const EDITOR =
  'div[contenteditable="true"][role="textbox"], div[contenteditable="true"][g_editable="true"], div[contenteditable="true"][aria-label]';

export class GmailSignedOutError extends Error {
  constructor() {
    super("Gmail is signed out in the Headhunter Chrome: run `pnpm hh browser:login gmail`");
    this.name = "GmailSignedOutError";
  }
}

/** The Gmail screen wasn't as expected. Only thrown while nothing can have been sent. */
export class GmailScreenError extends Error {
  constructor(message: string) {
    super(`Gmail screen: ${message}`);
    this.name = "GmailScreenError";
  }
}

export interface BrowserGmailOptions {
  browser?: BrowserManager;
  /** https://mail.google.com, or the practice range's `/gmail` in tests. */
  base?: string;
  /** The signed-in account index in `/mail/u/<n>/`. */
  account?: number;
  listTimeoutMs?: number;
  /** How long to look for a sent message in Sent before calling the outcome uncertain. */
  confirmTimeoutMs?: number;
  pollMs?: number;
  undoWindowMs?: number;
  /** Called when Gmail turns out to be signed out (the worker marks the session expired and asks to sign in). */
  onSignedOut?: () => Promise<void>;
}

export interface GmailDiagnosis {
  account: string;
  locale: string | null;
  recentThreads: number;
  rowsWithMessageIds: number;
  afterSearchThreads: number;
  sourceReadable: boolean | null;
  sourceHasMessageId: boolean | null;
}

export type BrowserGmail = GmailApi & {
  readonly kind: "browser";
  /** Read-only self-check against the live Gmail screen (counts only, no content). */
  diagnose(): Promise<GmailDiagnosis>;
};

interface RawRow {
  legacyThread: string;
  perm: string;
  msg: string;
}
interface Globals {
  ik: string;
  email: string;
  locale: string | null;
}
type Parsed = Awaited<ReturnType<typeof PostalMime.parse>>;
type Addr = NonNullable<Parsed["from"]>;

export const hexToDec = (hex: string) => BigInt(`0x${hex}`).toString(10);
export const decToHex = (dec: string) => BigInt(dec).toString(16);

/** Gmail's search route for a query (spaces written as "+", as Gmail writes them). */
export function searchHash(query: string, page = 1): string {
  const h = `#search/${encodeURIComponent(query).replace(/%20/g, "+")}`;
  return page > 1 ? `${h}/p${page}` : h;
}

function normHash(h: string): string {
  try {
    return decodeURIComponent(h.replace(/\+/g, "%20")).replace(/\s+/g, " ").trim().toLowerCase();
  } catch {
    return h.toLowerCase();
  }
}

export function emailsIn(s: string): string[] {
  return [...s.matchAll(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0].toLowerCase());
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

function htmlText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');
}

/** Thread and message ids of a list row: legacy hex ids where Gmail gives them, else from `thread-f:<decimal>`. */
export function rowIds(r: RawRow): { threadId: string; messageId: string } | null {
  const tDec = r.perm.match(/thread-[af]:(\d+)/)?.[1];
  const mDec = r.perm.match(/msg-[af]:(\d+)/)?.[1];
  const threadId = (r.legacyThread || (tDec ? decToHex(tDec) : "")).toLowerCase();
  if (!/^[0-9a-f]{6,}$/.test(threadId)) return null;
  // A thread's id is its first message's id: the fallback when a row carries no message id.
  const messageId = (r.msg || (mDec ? decToHex(mDec) : "") || threadId).toLowerCase();
  return { threadId, messageId };
}

/** Whether bytes are an RFC 822 message rather than an HTML page (a sign-in or error page). */
export function looksLikeMessage(raw: Buffer): boolean {
  const head = raw.subarray(0, 4096).toString("latin1");
  if (/^\s*</.test(head)) return false;
  return /^(received|from|date|message-id|mime-version|delivered-to|return-path|subject|to):/im.test(head);
}

function fmtAddr(a: Addr | undefined): string {
  if (!a) return "";
  if ("group" in a && Array.isArray(a.group)) return a.group.map((m) => fmtAddr(m as Addr)).join(", ");
  if (!a.address) return a.name ?? "";
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

async function readGlobals(page: Page): Promise<Globals | null> {
  return page
    .evaluate(() => {
      const g = (globalThis as { GLOBALS?: unknown[] }).GLOBALS;
      const at = (i: number) => (Array.isArray(g) && typeof g[i] === "string" ? (g[i] as string) : "");
      const fromTitle = document.title.match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? "";
      return {
        ik: at(9),
        email: (at(10).includes("@") ? at(10) : fromTitle).toLowerCase(),
        locale: at(17) || null,
      };
    })
    .catch(() => null);
}

/** The signed-in Gmail address in this profile, or null when Gmail sends the page to a sign-in screen. */
export async function gmailAccount(page: Page, base = GMAIL_BASE, account = 0, timeoutMs = 45_000) {
  const app = `${base.replace(/\/$/, "")}/mail/u/${account}/`;
  await page.goto(`${app}#inbox`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!page.url().startsWith(`${base.replace(/\/$/, "")}/mail/`)) return null;
    const g = await readGlobals(page);
    if (g?.email) return g.email;
    await page.waitForTimeout(500);
  }
  return null;
}

async function readList(page: Page) {
  return page.evaluate(() => {
    const shown = (e: Element | null | undefined) => !!e && e.getClientRects().length > 0;
    const main = [...document.querySelectorAll("div[role=main]")].find(shown) ?? null;
    const rows = main
      ? [...main.querySelectorAll("tr.zA")].filter(shown).map((r) => {
          const el = r.querySelector("[data-thread-id], [data-legacy-thread-id]") as HTMLElement | null;
          const d = el ? el.dataset : ({} as DOMStringMap);
          return {
            legacyThread: d.legacyThreadId ?? "",
            perm: d.threadId ?? "",
            msg: d.legacyLastNonDraftMessageId || d.legacyLastMessageId || d.legacyMessageId || "",
          };
        })
      : [];
    const empty = main ? [...main.querySelectorAll("td.TC")].some(shown) : false;
    const q = (document.querySelector("input[name=q]") as HTMLInputElement | null)?.value ?? null;
    return { main: !!main, rows, empty, q, hash: location.hash };
  });
}

async function setHash(page: Page, hash: string) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
}

async function lastVisible(scope: Page | Locator, selectors: string[]): Promise<Locator | null> {
  for (const s of selectors) {
    const l = scope.locator(s).filter({ visible: true });
    if ((await l.count()) > 0) return l.last();
  }
  return null;
}

export function browserGmail(opts: BrowserGmailOptions = {}): BrowserGmail {
  const base = (opts.base ?? GMAIL_BASE).replace(/\/$/, "");
  const appUrl = `${base}/mail/u/${opts.account ?? 0}/`;
  const listTimeout = opts.listTimeoutMs ?? 30_000;
  const confirmTimeout = opts.confirmTimeoutMs ?? 150_000;
  const pollMs = opts.pollMs ?? 5_000;
  const undoWindowMs = opts.undoWindowMs ?? UNDO_WINDOW_MS;
  const mgr = () => opts.browser ?? browser();
  /** message id → thread id, learned from list rows (the original message doesn't carry Gmail's thread id). */
  const threadOf = new Map<string, string>();

  const inApp = (page: Page) => page.url().startsWith(appUrl) && !/[?&]view=/.test(page.url());

  async function ensureApp(page: Page): Promise<Globals> {
    if (!inApp(page)) await page.goto(`${appUrl}#inbox`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const deadline = Date.now() + 45_000;
    for (;;) {
      if (!page.url().startsWith(`${base}/mail/`)) throw new GmailSignedOutError();
      const g = await readGlobals(page);
      if (g?.email && (await page.locator("div[role=main]").count()) > 0) return g;
      if (Date.now() > deadline) throw new GmailScreenError("Gmail didn't finish loading (no account on the page)");
      await page.waitForTimeout(500);
    }
  }

  async function withGmail<T>(fn: (page: Page, g: Globals) => Promise<T>): Promise<T> {
    try {
      return await mgr().withPage("gmail", async (page) => fn(page, await ensureApp(page)), {
        sessionKey: "gmail",
        keepOpen: true,
      });
    } catch (e) {
      if (e instanceof GmailSignedOutError) await opts.onSignedOut?.().catch(() => {});
      throw e;
    }
  }

  async function gotoList(page: Page, hash: string, query: string): Promise<RawRow[]> {
    let cur = await readList(page);
    if (normHash(cur.hash) === normHash(hash)) {
      // Same route: Gmail wouldn't reload it, so step away first.
      await setHash(page, "#inbox");
      await page.waitForTimeout(800);
      cur = await readList(page);
    }
    const before = JSON.stringify([cur.rows, cur.empty]);
    await setHash(page, hash);
    const started = Date.now();
    let last = "";
    let since = Date.now();
    for (;;) {
      const s = await readList(page);
      const sig = JSON.stringify([s.rows, s.empty]);
      if (sig !== last) {
        last = sig;
        since = Date.now();
      }
      const ready = s.main && normHash(s.hash) === normHash(hash) && (s.q === null || norm(s.q) === norm(query));
      if (ready) {
        const stableFor = Date.now() - since;
        // Gmail shows the previous list until the results arrive: trust a list that differs from it, or one that
        // stayed the same for a few seconds.
        if (sig !== before && (s.empty || s.rows.length > 0) && stableFor >= 600) return s.rows;
        if (stableFor >= 3_500) return s.rows;
      }
      if (Date.now() - started > listTimeout) throw new GmailScreenError(`search results didn't load (${query})`);
      await page.waitForTimeout(250);
    }
  }

  async function search(page: Page, query: string, max: number) {
    const out: { threadId: string; messageId: string }[] = [];
    const seen = new Set<string>();
    for (let p = 1; p <= Math.max(1, Math.ceil(max / PAGE_SIZE)); p++) {
      const rows = await gotoList(page, searchHash(query, p), query);
      for (const r of rows) {
        const ids = rowIds(r);
        if (!ids || seen.has(ids.threadId)) continue;
        seen.add(ids.threadId);
        threadOf.set(ids.messageId, ids.threadId);
        out.push(ids);
      }
      if (rows.length < PAGE_SIZE || out.length >= max) break;
    }
    return out.slice(0, max);
  }

  async function fetchRaw(page: Page, g: Globals, messageId: string): Promise<Buffer> {
    const ik = g.ik ? `ik=${encodeURIComponent(g.ik)}&` : "";
    const urls = [
      ...(/^[0-9a-f]+$/.test(messageId)
        ? [`${appUrl}?${ik}view=att&permmsgid=msg-f:${hexToDec(messageId)}&attid=0&disp=comp&safe=1&zw`]
        : []),
      `${appUrl}?${ik}view=att&th=${encodeURIComponent(messageId)}&attid=0&disp=comp&safe=1&zw`,
    ];
    for (const url of urls) {
      const r = await page.evaluate(async (u) => {
        const res = await fetch(u, { credentials: "include" });
        const bytes = new Uint8Array(await res.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000)
          bin += String.fromCharCode(...Array.from(bytes.subarray(i, i + 0x8000)));
        return { status: res.status, b64: btoa(bin) };
      }, url);
      const raw = Buffer.from(r.b64, "base64");
      if (r.status === 200 && looksLikeMessage(raw)) return raw;
    }
    throw new GmailScreenError(`couldn't read the original of message ${messageId}`);
  }

  function toMessage(m: Parsed, id: string, threadId: string, me: string) {
    const from = fmtAddr(m.from);
    const text = m.text ?? (m.html ? htmlText(m.html) : "");
    const at = m.date ? Date.parse(m.date) : Number.NaN;
    const decoded = new Set(["from", "to", "subject", "message-id", "in-reply-to", "references", "date"]);
    const headers = [
      { name: "From", value: from },
      { name: "To", value: (m.to ?? []).map((a) => fmtAddr(a)).join(", ") },
      { name: "Subject", value: m.subject ?? "" },
      { name: "Message-ID", value: m.messageId ?? "" },
      { name: "In-Reply-To", value: m.inReplyTo ?? "" },
      { name: "References", value: m.references ?? "" },
      { name: "Date", value: m.date ?? "" },
      ...m.headers.filter((h) => !decoded.has(h.key)).map((h) => ({ name: h.originalKey || h.key, value: h.value })),
    ];
    const parts: GmailPart[] = [];
    if (m.text) parts.push({ mimeType: "text/plain", body: { data: Buffer.from(m.text).toString("base64url") } });
    if (m.html) parts.push({ mimeType: "text/html", body: { data: Buffer.from(m.html).toString("base64url") } });
    return {
      id,
      threadId,
      labelIds: emailsIn(from).includes(me) ? ["SENT"] : ["INBOX"],
      snippet: text.replace(/\s+/g, " ").trim().slice(0, 200),
      internalDate: String(Number.isFinite(at) ? at : Date.now()),
      payload: { mimeType: "multipart/alternative", headers, parts } as GmailPart,
    };
  }

  // ---- sending ----

  async function composeRoot(page: Page, editor: Locator): Promise<Locator> {
    await page.evaluate(() => {
      for (const e of document.querySelectorAll("[data-hh-compose]")) e.removeAttribute("data-hh-compose");
    });
    await editor.evaluate((el) => {
      // The compose root: the nearest ancestor that is Gmail's compose container or holds the subject field.
      let n: HTMLElement | null = el.parentElement;
      let root: HTMLElement | null = null;
      for (let i = 0; n && i < 30; i++, n = n.parentElement) {
        if (n.matches("div.M9") || n.querySelector("input[name=subjectbox], input[name=subject]")) {
          root = n;
          break;
        }
      }
      (root ?? el.parentElement ?? el).setAttribute("data-hh-compose", "1");
    });
    return page.locator("[data-hh-compose]").first();
  }

  async function openCompose(page: Page, to: string[], subject: string): Promise<Locator> {
    const q = `view=cm&fs=1&tf=1&to=${encodeURIComponent(to.join(","))}&su=${encodeURIComponent(subject)}`;
    await page.goto(`${appUrl}?${q}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    if (!page.url().startsWith(`${base}/mail/`)) throw new GmailSignedOutError();
    const subj = page.locator("input[name=subjectbox]").filter({ visible: true }).first();
    const editor = page.locator(EDITOR).filter({ visible: true }).first();
    try {
      await subj.waitFor({ state: "visible", timeout: 45_000 });
      await editor.waitFor({ state: "visible", timeout: 15_000 });
    } catch {
      throw new GmailScreenError("the compose window didn't open");
    }
    const box = await composeRoot(page, editor);
    const got = await subj.inputValue();
    if (norm(got) !== norm(subject)) {
      await discard(box);
      throw new GmailScreenError(`the subject field reads "${got}"`);
    }
    return box;
  }

  async function waitForThread(page: Page, threadId: string, ms: number): Promise<boolean> {
    const dec = /^[0-9a-f]+$/.test(threadId) ? hexToDec(threadId) : "";
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const s = await page.evaluate(() => {
        const shown = (e: Element) => e.getClientRects().length > 0;
        const ids = (
          [...document.querySelectorAll("h2.hP, h2[data-legacy-thread-id], h2[data-thread-perm-id]")].filter(
            shown,
          ) as HTMLElement[]
        )
          .map((h) => h.dataset.legacyThreadId || h.dataset.threadPermId || "")
          .filter(Boolean);
        return { msgs: [...document.querySelectorAll("div.adn")].filter(shown).length, ids };
      });
      if (s.msgs > 0)
        return (
          s.ids.length === 0 || s.ids.some((x) => x.toLowerCase() === threadId || (!!dec && x.endsWith(`:${dec}`)))
        );
      await page.waitForTimeout(300);
    }
    return false;
  }

  async function openReply(page: Page, threadId: string, inReplyTo: string | null): Promise<Locator> {
    await setHash(page, `#all/${threadId}`);
    let opened = await waitForThread(page, threadId, 20_000);
    if (!opened && inReplyTo) {
      const hit = (await search(page, `rfc822msgid:${inReplyTo.replace(/^<|>$/g, "")}`, 1))[0];
      if (hit?.threadId === threadId) {
        await setHash(page, `#all/${hit.threadId}`);
        opened = await waitForThread(page, threadId, 20_000);
      }
    }
    if (!opened) throw new GmailScreenError(`couldn't open conversation ${threadId}`);
    const reply = await lastVisible(page, [
      "span.ams.bkH",
      '[role="link"]:text-is("Reply")',
      '[role="button"][data-tooltip="Reply"]',
      '[role="button"][aria-label="Reply"]',
    ]);
    if (!reply) throw new GmailScreenError("no Reply button in the conversation");
    await reply.click();
    const editor = page.locator("div[role=main]").locator(EDITOR).filter({ visible: true }).last();
    try {
      await editor.waitFor({ state: "visible", timeout: 20_000 });
    } catch {
      throw new GmailScreenError("the reply box didn't open");
    }
    return composeRoot(page, editor);
  }

  /** Refuses to send unless the screen shows exactly the intended recipients. */
  async function checkRecipients(page: Page, box: Locator, to: string[], me: string, isReply: boolean) {
    const found = await box.evaluate((root) => {
      const ed = root.querySelector('[contenteditable="true"]');
      const out = new Set<string>();
      const sel =
        "[email], [data-hovercard-id], [data-email], input[name=to], textarea[name=to], input[name=cc], textarea[name=cc], input[name=bcc], textarea[name=bcc]";
      for (const el of root.querySelectorAll(sel)) {
        if (ed?.contains(el)) continue;
        const v = [
          el.getAttribute("email"),
          el.getAttribute("data-hovercard-id"),
          el.getAttribute("data-email"),
          (el as HTMLInputElement).value,
        ]
          .filter(Boolean)
          .join(" ");
        for (const m of v.matchAll(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)) out.add(m[0].toLowerCase());
      }
      return [...out];
    });
    const same = (a: string[]) => a.length === to.length && to.every((x) => a.includes(x));
    const shown = found.filter((a) => a !== me || to.includes(me));
    if (shown.length && same(shown)) return;
    if (!found.length && isReply) {
      // A collapsed reply box may show names only: Reply answers the last message's sender, or, on our own last
      // message, its recipients.
      const last = await page.evaluate(() => {
        const msgs = [...document.querySelectorAll("div.adn")].filter((e) => e.getClientRects().length > 0);
        const m = msgs.at(-1);
        return {
          from: m?.querySelector(".gD[email]")?.getAttribute("email") ?? "",
          to: [...(m?.querySelectorAll(".g2[email]") ?? [])].map((e) => e.getAttribute("email") ?? ""),
        };
      });
      const expected = (last.from.toLowerCase() === me ? last.to : [last.from]).map((x) => x.toLowerCase());
      if (expected.filter(Boolean).length && same(expected.filter(Boolean))) return;
    }
    throw new GmailScreenError(
      `recipients don't match: expected ${to.join(", ")}, the screen shows ${found.join(", ") || "none"}`,
    );
  }

  async function fillBody(page: Page, box: Locator, email: OutgoingEmail) {
    const editor = box.locator(EDITOR).filter({ visible: true }).first();
    await editor.click();
    // Write at the top, above any signature or quoted text Gmail put in the box.
    await editor.evaluate((el) => {
      (el as HTMLElement).focus();
      const sel = window.getSelection();
      sel?.selectAllChildren(el);
      sel?.collapseToStart();
    });
    if (email.html) {
      await editor.evaluate((_el, html) => document.execCommand("insertHTML", false, html), email.html);
    } else {
      const lines = email.text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (i) await page.keyboard.press("Enter");
        if (lines[i]) await page.keyboard.insertText(lines[i]!);
      }
    }
    const want = norm(email.text || htmlText(email.html ?? "")).slice(0, 60);
    // biome-ignore lint/performance/useDomNodeTextContent: Gmail puts each typed line in its own <div>; only innerText keeps the line breaks.
    if (want && !norm(await editor.innerText()).includes(want))
      throw new GmailScreenError("the message body didn't take the text");
  }

  async function attach(page: Page, box: Locator, files: NonNullable<OutgoingEmail["attachments"]>) {
    if (!files.length) return;
    const input = page.locator('input[type=file][name="Filedata"]').first();
    if (!(await input.count())) throw new GmailScreenError("no file input for attachments");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-gmail-"));
    try {
      const paths = files.map((a) => {
        const p = path.join(dir, a.filename.replace(/[\\/]/g, "_"));
        fs.writeFileSync(p, a.content);
        return p;
      });
      await input.setInputFiles(paths);
      for (const a of files) await box.getByText(a.filename).first().waitFor({ timeout: 60_000 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function discard(box: Locator) {
    const btn = await lastVisible(box, [
      '[role="button"][data-tooltip^="Discard"]',
      '[role="button"][aria-label^="Discard"]',
    ]).catch(() => null);
    await btn?.click({ timeout: 3_000 }).catch(() => {});
  }

  async function refusal(page: Page): Promise<string | null> {
    const d = page.locator('[role="alertdialog"]').filter({ visible: true }).first();
    if (!(await d.count())) return null;
    const text = ((await d.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    await page.keyboard.press("Escape").catch(() => {});
    return text || "Gmail showed an error";
  }

  /**
   * Presses Send. Throws (nothing sent) only while the compose window is still open; once it closes, the message is
   * Gmail's and only `confirmSent` decides.
   */
  async function pressSend(page: Page, box: Locator) {
    const editor = box.locator(EDITOR).first();
    const alert = page.locator('[role="alertdialog"]').filter({ visible: true });
    /** Waits for the compose window to close (sent) or Gmail's error dialog (refused). */
    const outcome = async (ms: number): Promise<"closed" | "alert" | "open"> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (!(await editor.isVisible().catch(() => false))) return "closed";
        if ((await alert.count().catch(() => 0)) > 0) return "alert";
        await page.waitForTimeout(200);
      }
      return "open";
    };
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    let o = await outcome(8_000);
    if (o === "open") {
      const button = await lastVisible(box, [
        'div[role="button"].T-I-atl',
        '[role="button"][data-tooltip^="Send"]',
        '[role="button"][aria-label^="Send"]',
      ]);
      if (button) {
        await button.click();
        o = await outcome(10_000);
      }
    }
    if (o === "closed") return;
    const why = o === "alert" ? await refusal(page) : null;
    await discard(box);
    throw new GmailScreenError(`Gmail didn't send: ${why ?? "the compose window stayed open"}`);
  }

  async function confirmSent(
    page: Page,
    s: { to: string[]; subject: string; text: string; threadId: string | null; sentAt: number },
  ): Promise<{ id: string; threadId: string; messageId: string }> {
    const deadline = Date.now() + confirmTimeout;
    const want = norm(s.text).slice(0, 60);
    let last = "not in Sent yet";
    await page.waitForTimeout(Math.min(3_000, pollMs));
    for (;;) {
      try {
        if (!inApp(page)) {
          const wait = s.sentAt + undoWindowMs - Date.now();
          if (wait > 0) await page.waitForTimeout(wait);
        }
        const g = await ensureApp(page);
        const rows = await search(page, `in:sent to:(${s.to[0]}) newer_than:1d`, 10);
        for (const r of (s.threadId ? rows.filter((x) => x.threadId === s.threadId) : rows).slice(0, 3)) {
          const m = await PostalMime.parse(await fetchRaw(page, g, r.messageId));
          const at = m.date ? Date.parse(m.date) : Number.NaN;
          if (Number.isFinite(at) && at < s.sentAt - 120_000) continue;
          if (want && !norm(m.text ?? htmlText(m.html ?? "")).includes(want)) continue;
          if (!s.threadId && norm(m.subject ?? "") !== norm(s.subject)) continue;
          return { id: r.messageId, threadId: r.threadId, messageId: m.messageId ?? "" };
        }
        last = "not in Sent yet";
      } catch (e) {
        last = (e as Error).message;
      }
      if (Date.now() > deadline)
        throw new UncertainOutcomeError(
          `Send was pressed in Gmail but the message didn't show up in Sent (${last}); check Sent before retrying`,
        );
      await page.waitForTimeout(pollMs);
    }
  }

  return {
    kind: "browser",

    async profile() {
      const g = await withGmail(async (_p, gl) => gl);
      // The sync cursor is a Unix time: `history()` searches with `after:`.
      return { email: g.email, historyId: String(Math.floor(Date.now() / 1000)) };
    },

    async listMessages(q) {
      const rows = await withGmail((page) => search(page, q.query || "in:inbox", q.maxResults ?? PAGE_SIZE));
      return rows.map((r) => ({ id: r.messageId, threadId: r.threadId }));
    },

    async getMessage(id) {
      return withGmail(async (page, g) => {
        const m = await PostalMime.parse(await fetchRaw(page, g, id));
        let threadId = threadOf.get(id);
        if (!threadId && m.messageId)
          threadId = (await search(page, `rfc822msgid:${m.messageId.replace(/^<|>$/g, "")}`, 1))[0]?.threadId;
        return toMessage(m, id, threadId ?? id, g.email);
      });
    },

    async history(start) {
      const t = Number(start);
      const now = Math.floor(Date.now() / 1000);
      // Our cursor is a Unix time; anything else (a Gmail API historyId) means a full re-read.
      if (!Number.isFinite(t) || t < 1_500_000_000 || t > now + 86_400) return null;
      const rows = await withGmail((page) => search(page, `after:${t - HISTORY_OVERLAP_S}`, 200));
      return { historyId: String(now), addedIds: rows.map((r) => r.messageId) };
    },

    async send() {
      throw new Error("the Gmail screen can't send raw MIME: sendGmail uses sendEmail");
    },

    async sendEmail(email, threadId) {
      const to = [...new Set(emailsIn(email.to))];
      if (!to.length) throw new Error(`no recipient address in "${email.to}"`);
      return withGmail(async (page, g) => {
        await page.bringToFront().catch(() => {});
        const box = threadId
          ? await openReply(page, threadId, email.inReplyTo ?? null)
          : await openCompose(page, to, email.subject);
        try {
          await checkRecipients(page, box, to, g.email, !!threadId);
          await fillBody(page, box, email);
          await attach(page, box, email.attachments ?? []);
        } catch (e) {
          await discard(box);
          throw e;
        }
        const sentAt = Date.now();
        await pressSend(page, box);
        return confirmSent(page, {
          to,
          subject: email.subject,
          text: email.text || htmlText(email.html ?? ""),
          threadId: threadId ?? null,
          sentAt,
        });
      });
    },

    async ensureLabel() {
      return "";
    },

    async modify() {},

    async diagnose() {
      return withGmail(async (page, g) => {
        const now = Math.floor(Date.now() / 1000);
        const raw = await gotoList(page, searchHash("newer_than:2d"), "newer_than:2d");
        const recent = raw.map(rowIds).filter((x): x is NonNullable<typeof x> => !!x);
        const after = await search(page, `after:${now - 2 * 86_400}`, PAGE_SIZE);
        let sourceReadable: boolean | null = null;
        let sourceHasMessageId: boolean | null = null;
        if (recent[0]) {
          try {
            const m = await PostalMime.parse(await fetchRaw(page, g, recent[0].messageId));
            sourceReadable = true;
            sourceHasMessageId = !!m.messageId;
          } catch {
            sourceReadable = false;
          }
        }
        return {
          account: g.email,
          locale: g.locale,
          recentThreads: raw.length,
          rowsWithMessageIds: raw.filter((r) => r.msg || /msg-[af]:\d+/.test(r.perm)).length,
          afterSearchThreads: after.length,
          sourceReadable,
          sourceHasMessageId,
        };
      });
    },
  };
}

const gx = globalThis as unknown as { __hhBrowserGmail?: BrowserGmail };

/**
 * The Gmail backend to use: the Gmail API when its OAuth client and token are in Keychain (the older setup), else
 * the Gmail screen once `hh browser:login gmail` has signed in. Null when neither is set up.
 */
export async function gmailClient(): Promise<GmailApi | null> {
  if (gmailConfigured()) return realGmail();
  const s = (await getSetting("browser_sessions"))["gmail"];
  if (!s || s.status === "expired") return null;
  gx.__hhBrowserGmail ??= browserGmail({ onSignedOut: () => expireSession("gmail") });
  return gx.__hhBrowserGmail;
}

/** Which Gmail backend `gmailClient()` picks, without opening anything. */
export async function gmailMode(): Promise<"api" | "browser" | null> {
  if (gmailConfigured()) return "api";
  const s = (await getSetting("browser_sessions"))["gmail"];
  return s && s.status !== "expired" ? "browser" : null;
}
