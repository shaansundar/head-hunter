import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataPaths, env } from "@hh/core";
import { getPool } from "@hh/db";
import { type BrowserContext, chromium, type Page } from "playwright";
import { Pacer, paceFor } from "./pacing";

export class BrowserBusyError extends Error {
  constructor() {
    super(
      "The Headhunter Chrome profile is in use by another process (the worker or `hh browser:login`). Pause or stop it first.",
    );
  }
}

export interface BrowserOptions {
  profileDir?: string;
  headless?: boolean;
  /** Hold a Postgres advisory lock while the profile is open (worker and CLI share one Chrome profile). */
  lock?: boolean;
  viewport?: { width: number; height: number };
}

const LOCK_KEY = "hh:browser-profile";

/**
 * One persistent Chrome context (SPEC §17): real Chrome (`channel: "chrome"`) on the dedicated profile, headed by
 * default. Browser tasks are serialized by the `browser` queue (concurrency 1) plus per-site mutexes here.
 */
export class BrowserManager {
  private ctx: BrowserContext | null = null;
  private opening: Promise<BrowserContext> | null = null;
  private lockClient: {
    query: (q: string, v?: unknown[]) => Promise<{ rows: { ok: boolean }[] }>;
    release: () => void;
  } | null = null;
  private mutexes = new Map<string, Promise<void>>();
  /** Pages kept open across steps of one application (the Applicant suspends on questions). */
  readonly sessions = new Map<string, Page>();

  constructor(readonly opts: BrowserOptions = {}) {}

  async context(): Promise<BrowserContext> {
    if (this.ctx) return this.ctx;
    this.opening ??= this.open();
    try {
      return await this.opening;
    } finally {
      this.opening = null;
    }
  }

  private async open(): Promise<BrowserContext> {
    if (this.opts.lock !== false) {
      const client = await getPool().connect();
      const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext($1)) as ok", [
        LOCK_KEY,
      ]);
      if (!rows[0]?.ok) {
        client.release();
        throw new BrowserBusyError();
      }
      this.lockClient = client as never;
    }
    const dir = this.opts.profileDir ?? dataPaths.chromeProfile();
    fs.mkdirSync(dir, { recursive: true });
    const ctx = await chromium.launchPersistentContext(dir, {
      channel: "chrome",
      headless: this.opts.headless ?? env().HH_BROWSER_HEADLESS,
      viewport: this.opts.viewport ?? { width: 1360, height: 900 },
      acceptDownloads: true,
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      args: ["--disable-blink-features=AutomationControlled"],
    });
    // Code run in pages (snapshot, detectors) is serialized from TS compiled by esbuild/tsx with keepNames, which
    // wraps inner functions in a `__name()` helper that doesn't exist in the page: provide a no-op.
    await ctx.addInitScript({ content: "globalThis.__name = globalThis.__name || ((f) => f);" });
    ctx.on("close", () => {
      this.ctx = null;
      this.sessions.clear();
    });
    this.ctx = ctx;
    return ctx;
  }

  /** Runs `fn` with a page under the site's mutex (one task per site at a time). */
  async withPage<T>(
    site: string,
    fn: (page: Page, pacer: Pacer) => Promise<T>,
    opts: { sessionKey?: string; keepOpen?: boolean } = {},
  ): Promise<T> {
    const prev = this.mutexes.get(site) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    this.mutexes.set(
      site,
      prev.then(() => mine),
    );
    await prev;
    try {
      const page = await this.page(opts.sessionKey);
      try {
        return await fn(page, new Pacer(paceFor(site)));
      } finally {
        if (!opts.keepOpen) await this.closeSession(opts.sessionKey, page);
      }
    } finally {
      release();
      if (this.mutexes.get(site) === mine) this.mutexes.delete(site);
    }
  }

  /** The session's page (kept across suspensions), or a fresh one. */
  async page(sessionKey?: string): Promise<Page> {
    const existing = sessionKey ? this.sessions.get(sessionKey) : undefined;
    if (existing && !existing.isClosed()) return existing;
    const page = await (await this.context()).newPage();
    if (sessionKey) this.sessions.set(sessionKey, page);
    return page;
  }

  async closeSession(sessionKey: string | undefined, page?: Page) {
    const p = page ?? (sessionKey ? this.sessions.get(sessionKey) : undefined);
    if (sessionKey) this.sessions.delete(sessionKey);
    await p?.close().catch(() => {});
  }

  async close() {
    for (const p of this.sessions.values()) await p.close().catch(() => {});
    this.sessions.clear();
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
    if (this.lockClient) {
      await this.lockClient.query("select pg_advisory_unlock(hashtext($1)) as ok", [LOCK_KEY]).catch(() => {});
      this.lockClient.release();
      this.lockClient = null;
    }
  }
}

const g = globalThis as unknown as { __hhBrowser?: BrowserManager };

/** The process-wide browser (worker). Tests construct their own BrowserManager. */
export function browser(): BrowserManager {
  g.__hhBrowser ??= new BrowserManager();
  return g.__hhBrowser;
}

export function setBrowserForTests(b: BrowserManager | undefined) {
  g.__hhBrowser = b;
}

/**
 * Holds the profile lock (the same advisory lock a BrowserManager takes) without starting Playwright, for work that
 * uses the profile through a plain Chrome window (`hh browser:login gmail`).
 */
export async function withProfileLock<T>(fn: () => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext($1)) as ok", [LOCK_KEY]);
    if (!rows[0]?.ok) throw new BrowserBusyError();
    try {
      return await fn();
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

/** Google Chrome's binary on this Mac. */
export function chromeExecutable(): string {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
  ];
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error("Google Chrome not found in /Applications");
  return found;
}

/**
 * The arguments for opening the Headhunter profile in an ordinary Chrome window (no automation, so Google lets you
 * sign in). The keychain and password-store switches match what Playwright passes, so cookies saved here can be
 * read when the worker opens the same profile through Playwright.
 */
export function plainChromeArgs(url: string, profileDir = dataPaths.chromeProfile()): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--use-mock-keychain",
    "--password-store=basic",
    "--no-first-run",
    "--no-default-browser-check",
    url,
  ];
}

/** Opens the profile in an ordinary Chrome window. The caller holds the profile lock and stops it when done. */
export function launchPlainChrome(url: string, profileDir = dataPaths.chromeProfile()): ChildProcess {
  fs.mkdirSync(profileDir, { recursive: true });
  return spawn(chromeExecutable(), plainChromeArgs(url, profileDir), { stdio: "ignore" });
}
