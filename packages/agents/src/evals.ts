import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import type { RunResult } from "@hh/llm";
import { runByName } from "./registry";

export interface EvalCase {
  name: string;
  input: unknown;
  expect?: unknown;
  [k: string]: unknown;
}

export interface EvalGrade {
  score: number; // 0..1
  pass: boolean;
  notes?: string;
}

export interface EvalSuite {
  /** Grades one case. Default: deep partial match of `expect` against the output. */
  grade?: (c: EvalCase, r: RunResult<unknown>) => Promise<EvalGrade> | EvalGrade;
  /** Runs one case. Default: runByName(agent, case.input). */
  run?: (c: EvalCase) => Promise<RunResult<unknown>>;
  /** Cases from somewhere other than fixtures/evals/<agent> (e.g. the user's labelled postings in the DB). */
  cases?: () => Promise<EvalCase[]>;
  /** Aggregate metric printed after the table (e.g. scorer agreement %). */
  summarize?: (rows: { c: EvalCase; r: RunResult<unknown>; g: EvalGrade }[]) => string;
}

const suites = new Map<string, EvalSuite>();
export function registerEval(agent: string, suite: EvalSuite) {
  suites.set(agent, suite);
}

export function partialMatch(expected: unknown, actual: unknown, tol = 1e-3): boolean {
  if (typeof expected === "number" && typeof actual === "number") {
    return Math.abs(expected - actual) <= tol * Math.max(1, Math.abs(expected));
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((e) => actual.some((a) => partialMatch(e, a, tol)));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([k, v]) => partialMatch(v, (actual as Record<string, unknown>)[k], tol));
  }
  if (typeof expected === "string" && typeof actual === "string")
    return actual.toLowerCase().includes(expected.toLowerCase());
  return expected === actual;
}

export function loadCases(agent: string): EvalCase[] {
  const dir = path.join(repoRoot(), "fixtures", "evals", agent);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map(
      (f) =>
        ({
          name: f.replace(/\.json$/, ""),
          ...(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as object),
        }) as EvalCase,
    );
}

export async function runEval(agent: string, opts: { filter?: string } = {}) {
  const suite = suites.get(agent) ?? {};
  const all = suite.cases ? await suite.cases() : loadCases(agent);
  const cases = all.filter((c) => !opts.filter || c.name.includes(opts.filter));
  const rows: { c: EvalCase; r: RunResult<unknown>; g: EvalGrade }[] = [];
  for (const c of cases) {
    const r = suite.run ? await suite.run(c) : await runByName(agent, c.input);
    const g =
      r.status !== "succeeded"
        ? { score: 0, pass: false, notes: `${r.status}: ${r.error ?? ""}` }
        : suite.grade
          ? await suite.grade(c, r)
          : { score: partialMatch(c.expect, r.output) ? 1 : 0, pass: partialMatch(c.expect, r.output) };
    rows.push({ c, r, g });
  }
  return { rows, summary: suite.summarize?.(rows) };
}

export function formatEvalTable(agent: string, rows: { c: EvalCase; r: RunResult<unknown>; g: EvalGrade }[]) {
  const lines = [
    `Eval: ${agent}`,
    `${"case".padEnd(32)} ${"pass".padEnd(5)} ${"score".padEnd(6)} ${"cost".padEnd(8)} notes`,
  ];
  for (const { c, r, g } of rows) {
    lines.push(
      `${c.name.slice(0, 32).padEnd(32)} ${(g.pass ? "yes" : "NO").padEnd(5)} ${g.score.toFixed(2).padEnd(6)} ${`$${r.costUsd.toFixed(4)}`.padEnd(8)} ${g.notes ?? ""}`,
    );
  }
  const passed = rows.filter((r) => r.g.pass).length;
  const mean = rows.length ? rows.reduce((s, r) => s + r.g.score, 0) / rows.length : 0;
  const cost = rows.reduce((s, r) => s + r.r.costUsd, 0);
  lines.push(`\n${passed}/${rows.length} passed · mean score ${mean.toFixed(3)} · total cost $${cost.toFixed(4)}`);
  return lines.join("\n");
}
