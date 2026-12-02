import type { Page } from "playwright";
import type { PageActions } from "./actions";
import type { AdapterFiles } from "./adapters/fill";
import { type Detection, detect } from "./detect";
import { type SnapshotElement, snapshot } from "./snapshot";

/** What to put in a field: a value (text, option label, boolean for checkboxes), a file, or null (unknown). */
export type ResolvedValue =
  | { kind: "text" | "option"; value: string }
  | { kind: "check"; value: boolean }
  | { kind: "file"; file: "resume" | "cover_letter" }
  | null;
export type WizardResolver = (field: SnapshotElement, ctx: { headings: string[] }) => Promise<ResolvedValue>;

export type WizardResult =
  | { status: "ready_to_submit"; ref: string; steps: number; corrections: string[] }
  | { status: "confirmed"; steps: number }
  | { status: "needs_answers"; fields: SnapshotElement[]; steps: number }
  | { status: "blocked"; detection: Detection; steps: number }
  | { status: "stuck"; reason: string; steps: number };

const NEXT = /^\s*(next|continue|save and continue|save & continue|review( application)?|proceed)\b/i;

/** A radio group as one question: its legend as the label, its buttons' labels as the options. */
export function asQuestion(e: SnapshotElement, all: SnapshotElement[]): SnapshotElement {
  const group = all.filter((x) => x.role === "radio" && x.name === e.name);
  return { ...e, label: e.group ?? e.label, options: group.map((x) => x.label) };
}

function differs(e: SnapshotElement, v: ResolvedValue): boolean {
  if (!v) return false;
  if (v.kind === "check") return e.checked !== v.value;
  if (v.kind === "file") return !e.value;
  const cur = (e.value ?? "").trim().toLowerCase();
  return cur !== v.value.trim().toLowerCase();
}

/**
 * Drives a multi-step application (Workday-like wizards, LinkedIn Easy Apply modals, job-site questionnaires):
 * per step, fills what the resolver knows (and corrects wrong prefilled values, e.g. resume-parse mistakes),
 * stops at unknown required fields, and clicks "Next" until the final submit is the only way forward. It never
 * clicks the final submit itself.
 */
export async function driveWizard(
  page: Page,
  actions: PageActions,
  opts: { resolve: WizardResolver; files: AdapterFiles; maxSteps?: number },
): Promise<WizardResult> {
  const corrections: string[] = [];
  let lastSig = "";
  let sameCount = 0;
  let rescans = 0;
  for (let step = 0; step < (opts.maxSteps ?? 15); step++) {
    const d = await detect(page);
    if (d.confirmation.matched) return { status: "confirmed", steps: step };
    if (d.captcha || d.loginWall || d.checkpoint || d.rateLimited)
      return { status: "blocked", detection: d, steps: step };
    let s = await snapshot(page);
    let rescan = false;
    const unresolved: SnapshotElement[] = [];
    const doneGroups = new Set<string>();
    for (const e of s.elements) {
      if (e.disabled || e.role === "button" || e.role === "link" || e.hidden) continue;
      if (e.role === "radio" && e.name && doneGroups.has(e.name)) continue;
      const v = await opts.resolve(e, { headings: s.headings });
      if (!v) {
        const empty =
          e.role === "file"
            ? !e.value
            : e.role === "checkbox"
              ? !e.checked
              : e.role === "radio"
                ? !s.elements.some((x) => x.name === e.name && x.checked)
                : !(e.value ?? "").trim() || /^select/i.test(e.value ?? "");
        if (e.required && empty) unresolved.push(e.role === "radio" ? asQuestion(e, s.elements) : e);
        if (e.role === "radio" && e.name) doneGroups.add(e.name);
        continue;
      }
      if (e.role === "radio") {
        if (e.name) doneGroups.add(e.name);
        const group = s.elements.filter((x) => x.name === e.name);
        const want =
          v.kind === "option" || v.kind === "text"
            ? v.value.toLowerCase()
            : v.kind === "check"
              ? v.value
                ? "yes"
                : "no"
              : "";
        const target =
          group.find((x) => x.label.toLowerCase().includes(want)) ??
          group.find((x) => (x.value ?? "").toLowerCase() === want);
        if (target && !target.checked) await actions.check(target.ref, true);
        continue;
      }
      if (!differs(e, v)) continue;
      if (e.value && (v.kind === "text" || v.kind === "option") && e.role !== "combobox")
        corrections.push(`${e.label}: "${e.value}" → "${v.value}"`);
      if (v.kind === "file") {
        const f = opts.files[v.file];
        if (f) await actions.upload(e.ref, f, v.file === "resume" ? "resume.pdf" : "cover-letter.pdf");
        else if (e.required) unresolved.push(e);
        // Uploads can reveal parsed fields (resume parsing): scan this step again before moving on.
        rescan = true;
        break;
      }
      if (v.kind === "check") await actions.check(e.ref, v.value);
      else if (e.role === "combobox") await actions.select(e.ref, v.value);
      else await actions.fill(e.ref, v.value);
    }
    if (rescan && rescans < 3) {
      rescans++;
      step--;
      continue;
    }
    // Passwords are never answered or asked for: a password field means a sign-in/account step the caller handles.
    if (unresolved.some((e) => e.type === "password"))
      return { status: "stuck", reason: "the page asks for a password (sign-in or account step)", steps: step };
    if (unresolved.length) return { status: "needs_answers", fields: unresolved, steps: step };
    s = await snapshot(page);
    const next = s.elements.find((e) => e.role === "button" && !e.disabled && !e.hidden && NEXT.test(e.label));
    const final = s.elements.find((e) => e.finalSubmit && !e.disabled && !e.hidden);
    if (final && !next) return { status: "ready_to_submit", ref: final.ref, steps: step, corrections };
    if (!next) return { status: "stuck", reason: "no Next button and no final submit", steps: step };
    const sig = `${s.headings.join("|")}#${s.elements.length}`;
    sameCount = sig === lastSig ? sameCount + 1 : 0;
    lastSig = sig;
    if (sameCount >= 2) {
      const errs = (await detect(page)).validationErrors;
      return {
        status: "stuck",
        reason: `the step does not advance${errs.length ? `: ${errs.join("; ")}` : ""}`,
        steps: step,
      };
    }
    await actions.click(next.ref);
    await page.waitForTimeout(300);
  }
  return { status: "stuck", reason: "too many steps", steps: opts.maxSteps ?? 15 };
}
