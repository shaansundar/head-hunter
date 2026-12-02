import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { compileTypst, prepareProject } from "./compiler";
import { checkFit, type FitCheck, pageBudgetFor } from "./fit";
import type { ResumeAST } from "./rmd/ast";
import { type ParseIssue, parseRmdWithIds } from "./rmd/parse";
import { astToTemplateData } from "./rmd/typst";
import { getTemplate } from "./templates";

const run = promisify(execFile);

export interface PreviewResult {
  ok: boolean;
  svgs: string[];
  fit: FitCheck | null;
  issues: ParseIssue[];
  error?: string;
  ms: number;
  ast?: ResumeAST;
}

/**
 * Server-side SVG preview (the fallback when typst.ts WASM is unavailable). No auto-fit: shows the real layout.
 * `kind` is the document's kind: masters and track masters have no page limit.
 */
export async function previewRmd(rmd: string, templateName?: string, kind?: string): Promise<PreviewResult> {
  const t0 = Date.now();
  const { ast, issues } = parseRmdWithIds(rmd);
  if (issues.some((i) => i.severity === "error"))
    return { ok: false, svgs: [], fit: null, issues, ms: Date.now() - t0 };
  try {
    const template = getTemplate(templateName ?? ast.meta.template);
    const r = await compileTypst({ template, data: astToTemplateData(ast), formats: ["svg"] });
    return {
      ok: true,
      svgs: r.svg ?? [],
      fit: checkFit(r.markers, pageBudgetFor(kind, ast.meta.page_budget)),
      issues,
      ms: Date.now() - t0,
      ast,
    };
  } catch (e) {
    return { ok: false, svgs: [], fit: null, issues, error: (e as Error).message, ms: Date.now() - t0 };
  }
}

/** Typst project export: main.typ + hh.typ + data.json (+ README) as a zip. */
export async function exportTypstZip(ast: ResumeAST, templateName: string): Promise<Buffer> {
  const template = getTemplate(templateName);
  const dir = prepareProject(template, astToTemplateData(ast));
  fs.writeFileSync(
    path.join(dir, "README.txt"),
    `Headhunter resume project (${templateName}).\nCompile: typst compile --font-path <fonts> main.typ\nFonts: Inter, Source Sans 3, IBM Plex Sans, EB Garamond (SIL OFL).\n`,
  );
  const out = path.join(os.tmpdir(), `hh-export-${Date.now()}.zip`);
  try {
    await run("zip", ["-q", "-j", out, ...fs.readdirSync(dir).map((f) => path.join(dir, f))]);
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { force: true });
  }
}
