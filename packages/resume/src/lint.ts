import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ResumeAST } from "./rmd/ast";
import { inlineToPlain } from "./rmd/typst";

const run = promisify(execFile);

export interface LintIssue {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  id?: string;
}

export interface LintReport {
  ok: boolean;
  coverage: number;
  missing: { id: string; text: string }[];
  orderOk: boolean;
  inversions: { id: string; text: string }[];
  contact: { email: boolean; phone: boolean; links: number };
  nonStandardHeadings: string[];
  dateFormats: string[];
  overflowWords: string[];
  keywords?: { present: string[]; missing: string[] };
  extractedChars: number;
  issues: LintIssue[];
}

/** Letters and digits only, NFC (no compatibility folding, so broken ligature glyphs are caught). */
export function normText(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export async function pdfToText(pdf: Buffer, mode: "reading" | "bbox" = "reading"): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-lint-"));
  const file = path.join(dir, "in.pdf");
  fs.writeFileSync(file, pdf);
  try {
    const args = mode === "bbox" ? ["-bbox", file, "-"] : ["-enc", "UTF-8", file, "-"];
    const { stdout } = await run("pdftotext", args, { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STANDARD_HEADINGS = [
  "summary",
  "professional summary",
  "profile",
  "about",
  "objective",
  "experience",
  "work experience",
  "professional experience",
  "employment",
  "employment history",
  "skills",
  "technical skills",
  "core skills",
  "key skills",
  "education",
  "projects",
  "selected projects",
  "certifications",
  "certifications awards",
  "awards",
  "publications",
  "volunteering",
  "languages",
  "interests",
  "achievements",
  "honors",
];

/** `group`: items of one entry header (title and organisation), which a template may print in either order. */
function textsInOrder(ast: ResumeAST): { id: string; text: string; group?: string }[] {
  const out: { id: string; text: string; group?: string }[] = [];
  if (ast.meta.name) out.push({ id: "name", text: ast.meta.name });
  for (const s of ast.sections) {
    if (s.title) out.push({ id: s.id, text: s.title });
    for (const b of s.blocks) {
      if (b.type === "entry") {
        out.push({ id: b.id, text: inlineToPlain(b.title), group: b.id });
        if (b.org) out.push({ id: `${b.id}.org`, text: inlineToPlain(b.org), group: b.id });
        for (const p of b.body) out.push({ id: `${b.id}.body`, text: inlineToPlain(p) });
        for (const bl of b.bullets) out.push({ id: bl.id, text: inlineToPlain(bl.text) });
      } else if (b.type === "paragraph") out.push({ id: b.id, text: inlineToPlain(b.text) });
      else if (b.type === "bullets") for (const it of b.items) out.push({ id: it.id, text: inlineToPlain(it.text) });
    }
  }
  return out.filter((t) => normText(t.text).length >= 2);
}

function dateFormat(meta: string): string | null {
  if (/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{4}/i.test(meta)) return "Mon YYYY";
  if (/\b\d{1,2}\/\d{4}\b/.test(meta)) return "MM/YYYY";
  if (/\b\d{4}-\d{2}\b/.test(meta)) return "YYYY-MM";
  if (/\b\d{4}\b/.test(meta)) return "YYYY";
  return null;
}

/**
 * ATS lint (SPEC §9.6): extracts text with pdftotext in reading order and checks that every AST text appears
 * (catches glyph/ligature mapping problems and images of text), that reading order matches the AST order
 * (catches multi-column layouts), contact details, standard headings, date consistency, horizontal overflow,
 * and keyword coverage (reported only).
 */
export async function lintPdf(
  pdf: Buffer,
  ast: ResumeAST,
  opts: { keywords?: string[]; minMarginPt?: number } = {},
): Promise<LintReport> {
  const extracted = await pdfToText(pdf, "reading");
  const flat = normText(extracted);
  const issues: LintIssue[] = [];
  const texts = textsInOrder(ast);

  const missing: LintReport["missing"] = [];
  const inversions: LintReport["inversions"] = [];
  let lastPos = -1;
  let found = 0;
  // Items are checked in units: one item, or an entry's whole header (title and organisation in any order).
  for (let i = 0; i < texts.length; ) {
    const g = texts[i]!.group;
    let j = i + 1;
    while (g && j < texts.length && texts[j]!.group === g) j++;
    let unitEnd = -1;
    for (const t of texts.slice(i, j)) {
      const n = normText(t.text);
      const probe = n.slice(0, 48);
      const pos = flat.indexOf(probe);
      if (pos < 0 || (n.length > 48 && !flat.includes(n))) {
        missing.push(t);
        continue;
      }
      found++;
      // Any later occurrence at or after the cursor keeps order; else it is an inversion.
      const after = flat.indexOf(probe, Math.max(lastPos, 0));
      if (after < 0) inversions.push(t);
      else unitEnd = Math.max(unitEnd, after);
    }
    if (unitEnd >= 0) lastPos = unitEnd;
    i = j;
  }
  const coverage = texts.length ? found / texts.length : 1;
  if (coverage < 1) {
    issues.push({
      severity: coverage < 0.9 ? "error" : "warning",
      code: "text_coverage",
      message: `${missing.length} of ${texts.length} text items are not extractable (broken glyphs, ligatures or text as images): ${missing
        .slice(0, 3)
        .map((m) => `"${m.text.slice(0, 40)}"`)
        .join(", ")}`,
    });
  }
  const orderOk = inversions.length === 0;
  if (!orderOk) {
    issues.push({
      severity: "error",
      code: "reading_order",
      message: `Reading order differs from the document order for ${inversions.length} items (multi-column layout?), e.g. "${inversions[0]!.text.slice(0, 40)}"`,
    });
  }

  const email = !!ast.meta.contact.email && extracted.includes(ast.meta.contact.email);
  const digits = (ast.meta.contact.phone ?? "").replace(/\D/g, "");
  const phone = !!digits && extracted.replace(/\D/g, "").includes(digits.slice(-10));
  const links = ast.meta.contact.links.filter((l) =>
    normText(extracted).includes(normText(l.url.replace(/^https?:\/\//, ""))),
  ).length;
  if (ast.meta.kind === "resume") {
    if (!email)
      issues.push({ severity: "error", code: "contact_email", message: "Email is missing or not extractable." });
    if (!phone)
      issues.push({ severity: "warning", code: "contact_phone", message: "Phone is missing or not extractable." });
    if (links < ast.meta.contact.links.length)
      issues.push({
        severity: "warning",
        code: "contact_links",
        message: "Some contact links are not extractable as text.",
      });
  }

  const nonStandardHeadings =
    ast.meta.kind === "resume"
      ? ast.sections
          .map((s) => s.title)
          .filter(
            (t) =>
              t &&
              !STANDARD_HEADINGS.includes(
                t
                  .toLowerCase()
                  .replace(/[^a-z ]/g, "")
                  .replace(/\s+/g, " ")
                  .trim(),
              ),
          )
      : [];
  if (nonStandardHeadings.length) {
    issues.push({
      severity: "warning",
      code: "headings",
      message: `Non-standard headings: ${nonStandardHeadings.join(", ")}`,
    });
  }

  const formats = new Set<string>();
  for (const s of ast.sections)
    for (const b of s.blocks)
      if (b.type === "entry" && b.meta) {
        const f = dateFormat(b.meta);
        if (f && f !== "YYYY") formats.add(f);
      }
  if (formats.size > 1)
    issues.push({ severity: "warning", code: "dates", message: `Mixed date formats: ${[...formats].join(", ")}` });

  // Horizontal overflow: any word box beyond the minimum margin.
  const bbox = await pdfToText(pdf, "bbox");
  const minMargin = opts.minMarginPt ?? 36;
  const overflowWords: string[] = [];
  let pageWidth = 595;
  for (const line of bbox.split("\n")) {
    const pm = line.match(/<page width="([\d.]+)"/);
    if (pm) pageWidth = Number(pm[1]);
    const wm = line.match(/<word xMin="([\d.]+)" yMin="[\d.]+" xMax="([\d.]+)" yMax="[\d.]+">(.*)<\/word>/);
    if (wm && (Number(wm[2]) > pageWidth - minMargin + 1.5 || Number(wm[1]) < minMargin - 1.5))
      overflowWords.push(wm[3]!);
  }
  if (overflowWords.length) {
    issues.push({
      severity: "error",
      code: "overflow",
      message: `Text runs into the margin: ${overflowWords.slice(0, 5).join(" ")}`,
    });
  }

  let keywords: LintReport["keywords"];
  if (opts.keywords?.length) {
    const present = opts.keywords.filter((k) => flat.includes(normText(k)));
    keywords = { present, missing: opts.keywords.filter((k) => !present.includes(k)) };
    if (keywords.missing.length) {
      issues.push({
        severity: "info",
        code: "keywords",
        message: `Job keywords not in the resume (report only, never stuffed): ${keywords.missing.join(", ")}`,
      });
    }
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    coverage,
    missing,
    orderOk,
    inversions,
    contact: { email, phone, links },
    nonStandardHeadings,
    dateFormats: [...formats],
    overflowWords,
    keywords,
    extractedChars: extracted.length,
    issues,
  };
}
