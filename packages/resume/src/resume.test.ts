import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTypst } from "./compiler";
import { checkFit, fitDocument, ladder, pageBudgetFor, READABLE } from "./fit";
import { lintPdf } from "./lint";
import type { ResumeAST } from "./rmd/ast";
import { parseRmd, parseRmdWithIds, splitAttrs } from "./rmd/parse";
import { serializeRmd } from "./rmd/serialize";
import { astToTemplateData, escapeTypst, inlineToPlain, inlineToTypst, splitEntryMeta } from "./rmd/typst";
import { getTemplate, listTemplates, loadTemplateDir } from "./templates";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.join(here, "../fixtures/sample.rmd"), "utf8");

function longResume(bulletsPerRole: number, roles: number, budget: 1 | 2 = 1): ResumeAST {
  const { ast } = parseRmdWithIds(SAMPLE);
  const exp = ast.sections.find((s) => s.id === "experience")!;
  exp.blocks = Array.from({ length: roles }, (_, r) => ({
    type: "entry" as const,
    id: `exp-${r}`,
    title: `Engineer ${r}`,
    org: `Company ${r}`,
    meta: `Bengaluru · Jan ${2010 + r} – Dec ${2011 + r}`,
    attrs: {},
    body: [],
    bullets: Array.from({ length: bulletsPerRole }, (_, b) => ({
      id: `exp-${r}-b${b}`,
      text: `Delivered measurable improvement number ${b} for role ${r} by redesigning the data platform and coaching the team.`,
      attrs: { prio: String((b % 5) + 1) },
    })),
  }));
  return { ...ast, meta: { ...ast.meta, page_budget: budget } };
}

describe("RMD parser and serializer", () => {
  it("parses the SPEC §9.2 dialect", () => {
    const { ast, issues } = parseRmd(SAMPLE);
    expect(issues).toEqual([]);
    expect(ast.meta).toMatchObject({ name: "Priya Raman", template: "ats-plain", page_budget: 1 });
    expect(ast.meta.contact.links).toHaveLength(2);
    expect(ast.sections.map((s) => s.id)).toEqual(["summary", "experience", "skills", "education"]);
    const exp = ast.sections[1]!.blocks[0]!;
    expect(exp).toMatchObject({
      type: "entry",
      id: "exp-northwind",
      title: "Senior Data Engineer",
      org: "Northwind Payments",
      meta: "Bengaluru · Mar 2021 – Present",
    });
    if (exp.type !== "entry") throw new Error();
    expect(exp.bullets[0]).toMatchObject({ id: "b-nw-1", attrs: { fact: "f_aaa001", prio: "1" } });
    expect(exp.bullets[0]!.text).toContain("**dbt**");
    const skills = ast.sections[2]!.blocks[0]!;
    expect(skills.type).toBe("bullets");
  });

  it("round-trips: parse(serialize(ast)) == ast and serialization is stable", () => {
    const a = parseRmdWithIds(SAMPLE).ast;
    const text = serializeRmd(a);
    const b = parseRmdWithIds(text).ast;
    expect(b).toEqual(a);
    expect(serializeRmd(b)).toBe(text);
  });

  it("splits attributes, including quoted values, and ignores plain braces", () => {
    expect(splitAttrs('Shipped it {#b1 fact=f_1,f_2 prio=2 note="two words"}')).toEqual({
      text: "Shipped it",
      id: "b1",
      attrs: { fact: "f_1,f_2", prio: "2", note: "two words" },
    });
    expect(splitAttrs("Use {curly} braces in text").id).toBeNull();
  });

  it("assigns missing and duplicate IDs", () => {
    const src =
      "---\nname: X\n---\n## Experience\n### Eng | Acme\n- one\n- two {#dup}\n- three {#dup}\n## Skills\n- Go\n";
    const { ast } = parseRmdWithIds(src);
    const ids = ast.sections.flatMap((s) => [
      s.id,
      ...s.blocks.flatMap((b) => [
        b.id,
        ...(b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : []).map((x) => x.id),
      ]),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("dup");
    expect(ids).toContain("experience");
    expect(ids).toContain("skills-list");
  });

  it("keeps a raw Typst escape hatch with a warning", () => {
    const { ast, issues } = parseRmd("---\nname: X\n---\n## Extra {#extra}\n```typst {#raw1}\n#text(red)[hi]\n```\n");
    expect(ast.sections[0]!.blocks[0]).toEqual({ type: "raw_typst", id: "raw1", code: "#text(red)[hi]" });
    expect(issues.some((i) => i.message.includes("raw Typst"))).toBe(true);
  });

  it("reports front matter errors with line numbers", () => {
    const { issues } = parseRmd("---\nname: [unclosed\n---\n## A\n");
    expect(issues[0]?.severity).toBe("error");
  });
});

describe("Typst escaping", () => {
  it("escapes every markup character, comments and line-start markers", () => {
    expect(escapeTypst("#1 $5 @me <x> *a* _b_ `c` [d] ~ \\ = //")).toBe(
      "\\#1 \\$5 \\@me \\<x\\> \\*a\\* \\_b\\_ \\`c\\` \\[d\\] \\~ \\\\ \\= \\/\\/",
    );
    expect(escapeTypst("- not a list")).toBe("\\- not a list");
    expect(escapeTypst("1. not an enum")).toBe("1\\. not an enum");
  });
  it("converts only RMD inline markup", () => {
    expect(inlineToTypst("Cut **38%** of *cost* via [docs](https://x.io/a_b)")).toBe(
      'Cut #strong[38%] of #emph[cost] via #link("https://x.io/a_b")[docs]',
    );
    expect(inlineToTypst("snake_case and 5 * 3")).toBe("snake\\_case and 5 \\* 3");
    expect(inlineToPlain("Cut **38%** via [docs](https://x)")).toBe("Cut 38% via docs");
  });
  it("compiles hostile text without errors and keeps it extractable", async () => {
    const src =
      '---\nname: "A #B $C"\ncontact: { email: a@b.co }\n---\n## Experience\n### C# / .NET <Dev> | R&D @ ACME_Corp {#e}\n:: 2020 – 2021\n- Used `$PATH`, a*b, [x], ~/.bashrc, // not a comment, = sign, \\ backslash, 100% #1 {#b}\n';
    const { ast } = parseRmdWithIds(src);
    const r = await compileTypst({ template: getTemplate("ats-plain"), data: astToTemplateData(ast) });
    expect(r.pages).toBe(1);
    const lint = await lintPdf(r.pdf, ast);
    expect(lint.missing).toEqual([]);
  });
});

describe("templates and the fit engine", () => {
  it("ships the 5 gallery templates plus a letter template, all meeting the contract", async () => {
    const names = listTemplates().map((t) => t.name);
    for (const n of ["ats-plain", "clean", "modern", "compact", "academic", "letter"]) expect(names).toContain(n);
    const { ast } = parseRmdWithIds(SAMPLE);
    for (const name of ["ats-plain", "clean", "modern", "compact", "academic"]) {
      const r = await compileTypst({ template: getTemplate(name), data: astToTemplateData(ast) });
      const check = checkFit(r.markers, 1);
      expect(check.violations, name).toEqual([]);
      expect(r.markers.filter((m) => m.kind === "entry-start").length).toBeGreaterThan(5);
      const lint = await lintPdf(r.pdf, ast);
      expect(
        lint.issues.filter((i) => i.severity === "error"),
        name,
      ).toEqual([]);
      expect(lint.coverage, name).toBe(1);
      expect(lint.orderOk, name).toBe(true);
    }
  });

  it("never shrinks below the readability floors: 10.5 pt, 0.7 in, 92% spacing (ADR 011)", () => {
    const steps = ladder(getTemplate("ats-plain"));
    expect(steps.map((s) => s.step)).toEqual(["base", "density", "margin"]);
    expect(steps.at(-1)!.params).toMatchObject({ font_size: 10.5, margin: 0.7, spacing_scale: 0.92 });
    // A larger template comes down to the floors, never past them.
    expect(ladder(getTemplate("academic")).at(-1)!.params).toMatchObject({ font_size: 10.5, margin: 0.7 });
    // A template designed below a floor keeps its own size: compact is never shrunk.
    const compact = ladder(getTemplate("compact"));
    expect(compact.map((s) => s.step)).toEqual(["base", "density"]);
    expect(compact.at(-1)!.params).toMatchObject({ font_size: 10, margin: 0.6 });
    // An airy start comes back to normal spacing before going under it.
    expect(ladder(getTemplate("ats-plain"), "airy").map((s) => s.params.spacing_scale)).toEqual([1.08, 1, 0.92, 0.92]);
    for (const t of listTemplates())
      for (const s of ladder(t)) {
        expect(s.params.font_size!).toBeGreaterThanOrEqual(Math.min(t.defaults.font_size, READABLE.font_size));
        expect(s.params.margin!).toBeGreaterThanOrEqual(Math.min(t.defaults.margin, READABLE.margin));
      }
  });

  it("puts no page limit on masters and track masters", async () => {
    expect([pageBudgetFor("master", 1), pageBudgetFor("track", 2), pageBudgetFor("job", 1)]).toEqual([null, null, 1]);
    const ast = longResume(8, 6);
    const r = await compileTypst({ template: getTemplate("ats-plain"), data: astToTemplateData(ast) });
    expect(r.pages).toBeGreaterThan(2);
    expect(checkFit(r.markers, null).violations).toEqual([]);
    const out = await fitDocument({ ast, template: getTemplate("ats-plain"), pageBudget: null });
    expect(out.status).toBe("ok");
    expect(out.report.steps.map((s) => s.step)).toEqual(["base"]);
  });

  it("auto-fits a slightly overlong resume onto one page", async () => {
    const ast = longResume(2, 5);
    const base = await compileTypst({ template: getTemplate("ats-plain"), data: astToTemplateData(ast) });
    expect(base.pages).toBe(2);
    const out = await fitDocument({ ast, template: getTemplate("ats-plain") });
    expect(out.status).toBe("ok");
    expect(out.report.pages).toBe(1);
    expect(out.report.violations).toEqual([]);
    expect(out.report.steps.length).toBeGreaterThan(1);
  });

  it("never publishes an over-budget or split layout: a hopeless resume ends fit_failed", async () => {
    const ast = longResume(10, 6);
    const out = await fitDocument({ ast, template: getTemplate("ats-plain") });
    expect(out.status).toBe("fit_failed");
    expect(out.report.violations.map((v) => v.code)).toContain("over_budget");
    for (const s of out.report.steps) expect(s.ok && s.pages > 1).toBe(false);
  });

  it("uses the trim hook (step 4) when the deterministic ladder is not enough", async () => {
    const ast = longResume(10, 6);
    let calls = 0;
    const out = await fitDocument({
      ast,
      template: getTemplate("ats-plain"),
      trim: async (a) => {
        calls++;
        const copy = structuredClone(a);
        for (const s of copy.sections)
          for (const b of s.blocks) if (b.type === "entry") b.bullets = b.bullets.slice(0, 1);
        return copy;
      },
    });
    expect(calls).toBe(1);
    expect(out.status).toBe("ok");
    expect(out.report.trimmed).toBe(true);
    expect(out.report.pages).toBe(1);
  });

  it("keeps entries whole on a 2-page budget (no split entries, headings with their first entry)", async () => {
    const ast = longResume(6, 6, 2);
    const out = await fitDocument({ ast, template: getTemplate("modern") });
    if (out.status === "ok") {
      expect(out.report.pages).toBeLessThanOrEqual(2);
      expect(out.report.violations).toEqual([]);
    }
    const r = await compileTypst({ template: getTemplate("modern"), data: astToTemplateData(ast) });
    expect(
      checkFit(r.markers, 2).violations.filter((v) => v.code === "split_entry" || v.code === "orphan_heading"),
    ).toEqual([]);
  });
});

describe("ATS lint", () => {
  const fixtures = path.join(here, "../fixtures/templates");

  it("catches a seeded broken-glyph template (text not extractable)", async () => {
    const { ast } = parseRmdWithIds(SAMPLE);
    const r = await compileTypst({
      template: loadTemplateDir(path.join(fixtures, "broken-glyphs")),
      data: astToTemplateData(ast),
    });
    const lint = await lintPdf(r.pdf, ast);
    expect(lint.coverage).toBeLessThan(0.9);
    expect(lint.issues.find((i) => i.code === "text_coverage")?.severity).toBe("error");
    expect(lint.ok).toBe(false);
  });

  it("catches a two-column reading-order problem", async () => {
    const { ast } = parseRmdWithIds(SAMPLE);
    const r = await compileTypst({
      template: loadTemplateDir(path.join(fixtures, "two-column")),
      data: astToTemplateData(ast),
    });
    const lint = await lintPdf(r.pdf, ast);
    expect(lint.orderOk).toBe(false);
    expect(lint.issues.find((i) => i.code === "reading_order")?.severity).toBe("error");
  });

  it("reports keyword coverage without failing", async () => {
    const { ast } = parseRmdWithIds(SAMPLE);
    const r = await compileTypst({ template: getTemplate("ats-plain"), data: astToTemplateData(ast) });
    const lint = await lintPdf(r.pdf, ast, { keywords: ["Snowflake", "Terraform"] });
    expect(lint.keywords).toEqual({ present: ["Snowflake"], missing: ["Terraform"] });
    expect(lint.ok).toBe(true);
  });
});

describe("entry dates and the contact line (ADR 011)", () => {
  it("splits an entry's :: line into place and dates", () => {
    expect(splitEntryMeta("Remote · Jun 2022 – Aug 2022")).toEqual({ where: "Remote", when: "Jun 2022 – Aug 2022" });
    expect(splitEntryMeta("Delaware, United States (Remote) · Jan 2026 – Present")).toEqual({
      where: "Delaware, United States (Remote)",
      when: "Jan 2026 – Present",
    });
    expect(splitEntryMeta("Dec 2024 – May 2025")).toEqual({ where: null, when: "Dec 2024 – May 2025" });
    expect(splitEntryMeta("Jun'25 – May'26")).toEqual({ where: null, when: "Jun'25 – May'26" });
    expect(splitEntryMeta("Bengaluru · Hybrid")).toEqual({ where: "Bengaluru · Hybrid", when: null });
    expect(splitEntryMeta(null)).toEqual({ where: null, when: null });
  });

  it("wraps the contact line between items, never leaving a separator at a line's end or start", async () => {
    const { ast } = parseRmdWithIds(SAMPLE);
    ast.meta.contact.location = "Bengaluru, Karnataka, India";
    ast.meta.contact.links = [
      { label: "LinkedIn", url: "https://www.linkedin.com/in/someone-with-a-long-handle" },
      { label: "Portfolio", url: "https://someone-with-a-long-handle.example.dev" },
      { label: "GitHub", url: "https://github.com/someone-with-a-long-handle" },
    ];
    for (const name of ["ats-plain", "clean"]) {
      const r = await compileTypst({ template: getTemplate(name), data: astToTemplateData(ast) });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-contact-"));
      fs.writeFileSync(path.join(dir, "r.pdf"), r.pdf);
      const text = execFileSync("pdftotext", ["-layout", "-l", "1", path.join(dir, "r.pdf"), "-"], {
        encoding: "utf8",
      });
      fs.rmSync(dir, { recursive: true, force: true });
      const head = text.split("\n").slice(0, 8);
      const contact = head.filter((l) => /@|linkedin|github|example\.dev|Bengaluru/.test(l));
      expect(contact.length, name).toBeGreaterThan(1); // it did wrap
      for (const l of contact) expect(l.trim(), name).not.toMatch(/^\||\|$/);
      expect(contact.join(" "), name).toContain("github.com/someone-with-a-long-handle");
    }
  });
});
