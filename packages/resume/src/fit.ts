import { type CompileResult, compileTypst, type LayoutParams, type Marker } from "./compiler";
import type { ResumeAST } from "./rmd/ast";
import { astToTemplateData } from "./rmd/typst";
import type { TemplateInfo } from "./templates";

export type ViolationCode =
  | "over_budget"
  | "split_entry"
  | "orphan_heading"
  | "last_page_underfilled"
  | "long_bullet"
  | "missing_markers";

export interface Violation {
  code: ViolationCode;
  id?: string;
  detail: string;
}

export interface FitCheck {
  ok: boolean;
  pages: number;
  /** null: no page limit (master and track masters, ADR 011). */
  pageBudget: number | null;
  lastPageFill: number | null;
  violations: Violation[];
  warnings: Violation[];
}

export interface FitStep {
  step: "base" | "density" | "font" | "margin" | "trim" | "shrink_to_one" | "expand";
  params: LayoutParams;
  pages: number;
  ok: boolean;
  violations: string[];
  ms: number;
}

export interface FitReport extends FitCheck {
  status: "ok" | "fit_failed";
  params: LayoutParams;
  steps: FitStep[];
  trimmed: boolean;
}

/**
 * Master and track masters are working copies that are never sent, so they have no page limit and render at the
 * template's own size (ADR 011). Job resumes and letters keep their budget.
 */
export function pageBudgetFor(kind: string | null | undefined, budget: 1 | 2): 1 | 2 | null {
  return kind === "master" || kind === "track" ? null : budget;
}

/**
 * Fit checks from the template's position markers (SPEC §9.5): page budget (none when `pageBudget` is null),
 * split entries, orphaned headings (heading on a different page than its first block, or in the bottom 8%),
 * last-page fill ≥ 35% for 2-page budgets, and bullets longer than 3 lines (warning).
 */
export function checkFit(markers: Marker[], pageBudget: number | null): FitCheck {
  const violations: Violation[] = [];
  const warnings: Violation[] = [];
  const doc = markers.find((m) => m.kind === "doc");
  if (!doc) {
    return {
      ok: false,
      pages: 0,
      pageBudget,
      lastPageFill: null,
      violations: [{ code: "missing_markers", detail: "template emitted no doc marker (contract violation)" }],
      warnings,
    };
  }
  const pages = doc.pages ?? 1;
  const height = doc.height ?? 842;
  const margin = doc.margin ?? 54;
  const contentTop = margin;
  const contentBottom = height - margin;
  const contentHeight = contentBottom - contentTop;
  if (pageBudget !== null && pages > pageBudget) {
    violations.push({ code: "over_budget", detail: `${pages} pages, budget ${pageBudget}` });
  }

  const starts = new Map<string, Marker>();
  for (const m of markers) {
    if (m.kind === "entry-start" && !starts.has(m.id)) starts.set(m.id, m);
    if (m.kind === "entry-end") {
      const s = starts.get(m.id);
      if (s && s.page !== m.page)
        violations.push({ code: "split_entry", id: m.id, detail: `entry ${m.id} spans pages ${s.page}–${m.page}` });
    }
  }

  // Headings: the next entry-start after a section-start must be on the same page; not in the bottom 8%.
  markers.forEach((m, i) => {
    if (m.kind !== "section-start") return;
    const next = markers.slice(i + 1).find((x) => x.kind === "entry-start" || x.kind === "section-start");
    if (next && next.kind === "entry-start" && next.page !== m.page) {
      violations.push({
        code: "orphan_heading",
        id: m.id,
        detail: `heading "${m.id}" is on page ${m.page}, its first entry on ${next.page}`,
      });
    } else if ((m.y ?? 0) > contentBottom - 0.08 * contentHeight && (!next || next.page !== m.page)) {
      violations.push({
        code: "orphan_heading",
        id: m.id,
        detail: `heading "${m.id}" sits in the bottom 8% of page ${m.page}`,
      });
    }
  });

  let lastPageFill: number | null = null;
  const onLast = markers.filter((m) => m.page === pages && typeof m.y === "number");
  if (onLast.length) {
    const maxY = Math.max(...onLast.map((m) => m.y!));
    lastPageFill = Math.max(0, Math.min(1, (maxY - contentTop) / contentHeight));
  }
  if (pageBudget === 2 && pages === 2 && lastPageFill !== null && lastPageFill < 0.35) {
    violations.push({
      code: "last_page_underfilled",
      detail: `last page is ${Math.round(lastPageFill * 100)}% full (min 35%)`,
    });
  }

  // Bullet length: lines ≈ Δy / baseline-to-baseline distance.
  const fs = doc.font_size ?? 10.5;
  const lineHeight = 0.72 * fs + (doc.leading ?? 0.55 * fs);
  const bStarts = new Map<string, Marker>();
  for (const m of markers) {
    if (m.kind === "bullet-start") bStarts.set(m.id, m);
    if (m.kind === "bullet-end") {
      const s = bStarts.get(m.id);
      if (s && s.page === m.page && typeof s.y === "number" && typeof m.y === "number") {
        const lines = Math.round((m.y - s.y) / lineHeight) + 1;
        if (lines > 3)
          warnings.push({ code: "long_bullet", id: m.id, detail: `bullet ${m.id} renders on ${lines} lines (max 3)` });
      }
    }
  }
  return { ok: violations.length === 0, pages, pageBudget, lastPageFill, violations, warnings };
}

export type Compile = (args: {
  template: TemplateInfo;
  data: ReturnType<typeof astToTemplateData>;
  params: LayoutParams;
}) => Promise<CompileResult>;

const DENSITY_START: Record<string, number> = { tight: 0.92, normal: 1, airy: 1.08 };

/**
 * Readability floors (ADR 011). The fitter never shrinks type below 10.5 pt, margins below 0.7 in or spacing
 * below 92% of the template's own; past that, content is cut (the Tailor drops low-priority bullets) or the fit
 * fails. A template whose own defaults sit below a floor (compact) keeps its defaults and is never shrunk.
 */
export const READABLE = { font_size: 10.5, margin: 0.7, spacing: 0.92 } as const;

/** The deterministic part of the ladder: a little less spacing, then type and margins down to the floors. */
export function ladder(t: TemplateInfo, density: string = "normal"): { step: FitStep["step"]; params: LayoutParams }[] {
  const d = t.defaults;
  const s0 = round(d.spacing * (DENSITY_START[density] ?? 1));
  const steps: { step: FitStep["step"]; params: LayoutParams }[] = [];
  const base: LayoutParams = { font_size: d.font_size, leading: d.leading, margin: d.margin, spacing_scale: s0 };
  steps.push({ step: "base", params: base });
  let last = base;
  for (const f of [1, READABLE.spacing]) {
    const sp = round(d.spacing * f);
    if (sp < (last.spacing_scale ?? 1) - 1e-9) {
      last = { ...last, spacing_scale: sp };
      steps.push({ step: "density", params: last });
    }
  }
  const minFont = Math.max(d.min_font_size, READABLE.font_size);
  for (let fsz = d.font_size - 0.5; fsz >= minFont - 1e-9; fsz -= 0.5) {
    last = { ...last, font_size: round(fsz) };
    steps.push({ step: "font", params: last });
  }
  if (READABLE.margin < (last.margin ?? d.margin) - 1e-9) {
    last = { ...last, margin: READABLE.margin };
    steps.push({ step: "margin", params: last });
  }
  return steps;
}

function round(n: number) {
  return Math.round(n * 1000) / 1000;
}

export interface FitOutcome {
  status: "ok" | "fit_failed";
  ast: ResumeAST;
  report: FitReport;
  result: CompileResult | null;
}

/**
 * Auto-fit (SPEC §9.5): deterministic ladder, then the optional agent trim (step 4, wired in Phase 7), then
 * `fit_failed`. Never returns status "ok" with a violation.
 */
export async function fitDocument(args: {
  ast: ResumeAST;
  template: TemplateInfo;
  /** Defaults to the AST's front matter; null means no page limit. */
  pageBudget?: 1 | 2 | null;
  trim?: (ast: ResumeAST, check: FitCheck) => Promise<ResumeAST | null>;
  compile?: Compile;
  baseParams?: LayoutParams;
}): Promise<FitOutcome> {
  const compile: Compile = args.compile ?? ((a) => compileTypst(a));
  const budget = args.pageBudget !== undefined ? args.pageBudget : (args.ast.meta.page_budget ?? 1);
  const steps: FitStep[] = [];
  let ast = args.ast;
  let trimmed = false;

  const attempt = async (step: FitStep["step"], params: LayoutParams, b: number | null) => {
    const p = { ...args.baseParams, ...params };
    const result = await compile({ template: args.template, data: astToTemplateData(ast), params: p });
    const check = checkFit(result.markers, b);
    steps.push({
      step,
      params: p,
      pages: check.pages,
      ok: check.ok,
      violations: check.violations.map((v) => v.code),
      ms: result.ms,
    });
    return { result, check, params: p };
  };

  const runLadder = async (b: number | null) => {
    let last: Awaited<ReturnType<typeof attempt>> | null = null;
    for (const s of ladder(args.template, ast.meta.style.density)) {
      last = await attempt(s.step, s.params, b);
      if (last.check.ok) return { pass: last, last };
      // Only overflow is cured by tightening; structural violations (split entries) would also be.
      if (
        !last.check.violations.some(
          (v) => v.code === "over_budget" || v.code === "orphan_heading" || v.code === "split_entry",
        )
      ) {
        return { pass: null, last };
      }
    }
    return { pass: null, last };
  };

  const done = (status: FitOutcome["status"], r: Awaited<ReturnType<typeof attempt>>): FitOutcome => ({
    status,
    ast,
    result: status === "ok" ? r.result : r.result,
    report: { ...r.check, status, params: r.params, steps, trimmed },
  });

  let { pass, last } = await runLadder(budget);
  if (pass) return done("ok", pass);

  // Two-page budget with an underfilled last page: try one page, then expand to fill.
  if (last && budget === 2 && last.check.violations.every((v) => v.code === "last_page_underfilled")) {
    const one = await runLadder(1);
    if (one.pass) {
      steps.push({ ...steps.at(-1)!, step: "shrink_to_one" });
      return done("ok", one.pass);
    }
    const d = args.template.defaults;
    for (const [sp, fsz] of [
      [1.08, d.font_size],
      [1.15, d.font_size],
      [1.15, d.font_size + 0.5],
    ] as const) {
      const r = await attempt(
        "expand",
        { font_size: fsz, leading: d.leading, margin: d.margin, spacing_scale: round(d.spacing * sp) },
        2,
      );
      if (r.check.ok) return done("ok", r);
      last = r;
    }
  }

  // Step 4: agent-assisted trim, then the deterministic ladder again.
  if (args.trim && last) {
    for (let round = 0; round < 3; round++) {
      if (!last) break;
      const next = await args.trim(ast, last.check);
      if (!next) break;
      ast = next;
      trimmed = true;
      const again = await runLadder(budget);
      if (again.pass) return done("ok", again.pass);
      last = again.last;
    }
  }
  if (!last) throw new Error("fit ladder produced no attempt");
  return done("fit_failed", last);
}
