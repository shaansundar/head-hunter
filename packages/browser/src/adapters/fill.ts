import type { Locator, Page } from "playwright";
import { matchOption, type PageActions } from "../actions";
import { type SnapshotElement, snapshot } from "../snapshot";
import { asQuestion } from "../wizard";

export interface FillAnswer {
  key: string;
  label: string;
  type: string;
  value: string | number | boolean | string[] | null;
  display: string | null;
  standard?: string | null;
}

export interface AdapterFiles {
  resume: string | null;
  cover_letter: string | null;
}

export interface FillReport {
  filled: { key: string; how: string }[];
  missing: { key: string; label: string; reason: string }[];
  /** Required fields on the page that no answer covered (custom questions for the LLM or the candidate). */
  unhandled: SnapshotElement[];
  uploads: { key: string; ok: boolean; verified: string }[];
}

const cssAttr = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Candidate locators for an ATS field key (name, id, data-field). */
export function fieldLocator(page: Page, key: string): Locator {
  const k = cssAttr(key);
  return page.locator(`[name="${k}"], [id="${k}"], [data-field="${k}"]`);
}

function asText(a: FillAnswer): string {
  if (a.display) return a.display;
  if (Array.isArray(a.value)) return a.value.join(", ");
  if (typeof a.value === "boolean") return a.value ? "Yes" : "No";
  return String(a.value ?? "");
}

async function refOf(loc: Locator): Promise<string | null> {
  return loc.getAttribute("data-hh-ref").catch(() => null);
}

/**
 * Fills a form from answer keys (the ATS field names from SPEC §10.2's question fetch). Works on Greenhouse, Lever and
 * Ashby field naming; anything required but unanswered is returned as `unhandled`.
 */
export async function fillAnswers(
  page: Page,
  actions: PageActions,
  answers: FillAnswer[],
  files: AdapterFiles,
): Promise<FillReport> {
  await snapshot(page); // assign refs
  const report: FillReport = { filled: [], missing: [], unhandled: [], uploads: [] };
  for (const a of answers) {
    const all = fieldLocator(page, a.key);
    const n = await all.count();
    if (n === 0) {
      report.missing.push({ key: a.key, label: a.label, reason: "field not on the page" });
      continue;
    }
    const first = all.first();
    const info = await first.evaluate((el) => ({
      tag: el.tagName.toLowerCase(),
      type: (el as HTMLInputElement).type ?? null,
      hasButtons: el.querySelectorAll("button").length > 0 || !!el.closest("[data-field]")?.querySelector("button"),
    }));
    try {
      if (info.type === "file") {
        const file = a.standard === "cover_letter" || /cover/i.test(a.key) ? files.cover_letter : files.resume;
        if (!file) {
          report.missing.push({ key: a.key, label: a.label, reason: "no file for this upload" });
          continue;
        }
        const ref = await refOf(first);
        const r = await actions.upload(ref!, file);
        report.uploads.push({ key: a.key, ok: r.ok, verified: r.verified });
        if (r.ok) report.filled.push({ key: a.key, how: "upload" });
        else report.missing.push({ key: a.key, label: a.label, reason: "upload not verified" });
        continue;
      }
      if (info.tag === "select") {
        const r = await actions.select((await refOf(first))!, asText(a));
        if (r.ok) report.filled.push({ key: a.key, how: `select ${r.selected}` });
        else report.missing.push({ key: a.key, label: a.label, reason: r.error ?? "no matching option" });
        continue;
      }
      if (info.type === "radio" || info.type === "checkbox") {
        const wanted = Array.isArray(a.value) ? (a.display?.split(/,\s*/) ?? a.value.map(String)) : [asText(a)];
        const opts: { ref: string; label: string; value: string }[] = [];
        for (let i = 0; i < n; i++) {
          const el = all.nth(i);
          const ref = await refOf(el);
          if (!ref) continue;
          const meta = await el.evaluate((x) => ({
            value: (x as HTMLInputElement).value,
            label: (x.closest("label")?.textContent ?? "").trim(),
          }));
          opts.push({ ref, ...meta });
        }
        let ok = 0;
        for (const w of wanted) {
          const hit = matchOption(
            opts.map((o) => ({ label: o.label || o.value, value: o.value })),
            w,
          );
          const target = hit ? opts.find((o) => o.value === hit.value) : null;
          if (target) {
            await actions.check(target.ref, true);
            ok++;
          }
        }
        if (ok) report.filled.push({ key: a.key, how: `${info.type} ×${ok}` });
        else if (info.type === "checkbox" && n === 1 && (a.value === true || /^(yes|true|agree)/i.test(asText(a)))) {
          await actions.check((await refOf(first))!, true);
          report.filled.push({ key: a.key, how: "checkbox" });
        } else report.missing.push({ key: a.key, label: a.label, reason: `no option like "${wanted.join(", ")}"` });
        continue;
      }
      if (info.type === "hidden" || info.hasButtons) {
        // Ashby-style Yes/No buttons bound to a hidden input.
        const container = page.locator(`[data-field="${cssAttr(a.key)}"]`).first();
        const want = typeof a.value === "boolean" ? (a.value ? "Yes" : "No") : asText(a);
        const btn = container
          .getByRole("button", { name: new RegExp(`^\\s*${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") })
          .first();
        if ((await btn.count()) === 0) {
          report.missing.push({ key: a.key, label: a.label, reason: "no matching choice button" });
          continue;
        }
        await snapshot(page);
        await actions.click((await refOf(btn))!);
        report.filled.push({ key: a.key, how: `button ${want}` });
        continue;
      }
      await actions.fill((await refOf(first))!, asText(a));
      report.filled.push({ key: a.key, how: "text" });
    } catch (e) {
      report.missing.push({ key: a.key, label: a.label, reason: (e as Error).message.slice(0, 200) });
    }
  }
  // Required inputs still empty (custom questions the package didn't know about).
  const s = await snapshot(page);
  const seen = new Set<string>();
  for (const e of s.elements) {
    if (!e.required || e.disabled || e.role === "button" || e.role === "link") continue;
    const groupKey = e.name ?? e.ref;
    if (seen.has(groupKey)) continue;
    const empty =
      e.role === "file"
        ? !e.value
        : e.role === "checkbox" || e.role === "radio"
          ? !s.elements.some((x) => x.name === e.name && x.checked)
          : !(e.value ?? "").trim() || /^select/i.test(e.value ?? "");
    if (empty && !(e.hidden && e.role !== "file")) {
      seen.add(groupKey);
      report.unhandled.push(e.role === "radio" ? asQuestion(e, s.elements) : e);
    }
  }
  return report;
}
