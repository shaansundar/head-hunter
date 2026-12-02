import type { Page } from "playwright";
import type { PageActions } from "../actions";
import { type AdapterFiles, type FillAnswer, type FillReport, fillAnswers } from "./fill";

export * from "./fill";

export interface AdapterContext {
  answers: FillAnswer[];
  files: AdapterFiles;
}

/** Deterministic adapters for ATS forms whose field names come from their posting APIs (SPEC §10.1). */
export interface SiteAdapter {
  ats: string;
  /** Opens the form from the posting URL (e.g. clicks "Apply"), if needed. */
  open(page: Page, actions: PageActions, url: string): Promise<void>;
  fill(page: Page, actions: PageActions, ctx: AdapterContext): Promise<FillReport>;
}

async function gotoForm(page: Page, url: string, applySuffix: string | null) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  if ((await page.locator("form").count()) > 0) return;
  if (applySuffix && !page.url().endsWith(applySuffix)) {
    await page.goto(`${page.url().replace(/\/$/, "")}${applySuffix}`, { waitUntil: "domcontentloaded" });
    return;
  }
  const apply = page
    .getByRole("link", { name: /^apply( for this job| now)?$/i })
    .or(page.getByRole("button", { name: /^apply( for this job| now)?$/i }));
  if ((await apply.count()) > 0) {
    await apply.first().click();
    await page.waitForLoadState("domcontentloaded");
  }
}

const byKey = (ats: string, applySuffix: string | null): SiteAdapter => ({
  ats,
  open: (page, _a, url) => gotoForm(page, url, applySuffix),
  fill: (page, actions, ctx) => fillAnswers(page, actions, ctx.answers, ctx.files),
});

export const ADAPTERS: Record<string, SiteAdapter> = {
  greenhouse: byKey("greenhouse", null),
  lever: byKey("lever", "/apply"),
  ashby: byKey("ashby", "/application"),
};

export function adapterFor(atsType: string | null | undefined): SiteAdapter | null {
  return atsType ? (ADAPTERS[atsType] ?? null) : null;
}
