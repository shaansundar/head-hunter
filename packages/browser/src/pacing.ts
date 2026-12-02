import { env } from "@hh/core";
import type { Locator, Page } from "playwright";

export type Pace = "human" | "light" | "none";

/** Sites where the owner is logged in get human pacing (SPEC §17); anonymous ATS forms a light pace. */
export const LOGGED_IN_SITES = new Set(["linkedin", "naukri", "instahyre", "cutshort", "workday"]);

export function paceFor(site: string): Pace {
  const forced = env().HH_BROWSER_PACE;
  if (forced !== "auto") return forced;
  return LOGGED_IN_SITES.has(site.split(":")[0]!) ? "human" : "light";
}

/** Log-normal sample with the given median and spread (sigma of the underlying normal). */
export function logNormal(median: number, sigma = 0.5, rand: () => number = Math.random): number {
  const u = Math.max(1e-9, rand());
  const v = Math.max(1e-9, rand());
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return median * Math.exp(sigma * z);
}

const PROFILES: Record<Pace, { between: number; char: number; dwell: number; max: number }> = {
  human: { between: 900, char: 95, dwell: 2500, max: 8000 },
  light: { between: 250, char: 18, dwell: 600, max: 2500 },
  none: { between: 0, char: 0, dwell: 0, max: 0 },
};

export class Pacer {
  constructor(
    readonly pace: Pace,
    private readonly rand: () => number = Math.random,
  ) {}

  private ms(kind: "between" | "dwell") {
    const p = PROFILES[this.pace];
    return p[kind] === 0 ? 0 : Math.min(p.max, logNormal(p[kind], 0.45, this.rand));
  }

  async between(page?: Page) {
    const ms = this.ms("between");
    if (ms > 0) await (page ? page.waitForTimeout(ms) : new Promise((r) => setTimeout(r, ms)));
  }

  async dwell(page: Page) {
    const ms = this.ms("dwell");
    if (ms > 0) await page.waitForTimeout(ms);
  }

  /** Per-character typing delay (ms) for `pressSequentially`. */
  charDelay(): number {
    const c = PROFILES[this.pace].char;
    return c === 0 ? 0 : Math.round(Math.min(400, logNormal(c, 0.35, this.rand)));
  }

  /** Scroll the element into view, move the mouse along a curve to it, then pause briefly. */
  async approach(page: Page, target: Locator) {
    await target.scrollIntoViewIfNeeded().catch(() => {});
    if (this.pace !== "human") return;
    const box = await target.boundingBox().catch(() => null);
    if (!box) return;
    const steps = 8 + Math.floor(this.rand() * 10);
    await page.mouse.move(
      box.x + box.width * (0.3 + this.rand() * 0.4),
      box.y + box.height * (0.3 + this.rand() * 0.4),
      { steps },
    );
    await page.waitForTimeout(Math.min(600, logNormal(180, 0.4, this.rand)));
  }
}
