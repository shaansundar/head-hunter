import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataPaths } from "@hh/core";
import { desc, eq, getArtifact, getDb, publish, resumeDocuments, resumeTemplates, storeArtifact } from "@hh/db";
import { type ContentBlockParam, defineAgent, runAgent, tool } from "@hh/llm";
import {
  astToTemplateData,
  checkFit,
  compileTypst,
  getTemplate,
  headRevision,
  LIB_FILE,
  lintPdf,
  loadTemplateDir,
  parseRmdWithIds,
  pdfToPngs,
  pdfToText,
  RESUME_PKG_DIR,
  type ResumeAST,
  revisionAst,
  slug,
  userTemplatesDir,
  visualSimilarity,
} from "@hh/resume";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const TemplateDesignInput = z.object({
  designArtifactId: z.string(),
  name: z.string().optional(),
});
export type TemplateDesignInput = z.infer<typeof TemplateDesignInput>;

export const TemplateDesignResult = z.object({
  label: z.string(),
  description: z.string(),
  fontNotes: z.string(),
});

export const MAX_COMPILES = 6;

interface Attempt {
  mainTyp: string;
  score: number;
  png: Buffer;
  atsSafe: boolean;
  pages: number;
}

/** The resume data the recreated template renders: the master document if there is one, else the sample. */
async function sampleAst(): Promise<ResumeAST> {
  const [master] = await getDb()
    .select()
    .from(resumeDocuments)
    .where(eq(resumeDocuments.kind, "master"))
    .orderBy(desc(resumeDocuments.createdAt))
    .limit(1);
  if (master?.headRevisionId) return revisionAst(await headRevision(master.id));
  return parseRmdWithIds(fs.readFileSync(path.join(RESUME_PKG_DIR, "fixtures", "sample.rmd"), "utf8")).ast;
}

function defaultsFrom(mainTyp: string) {
  const m = mainTyp.match(/params\(([^)]*)\)/);
  const get = (k: string, d: number) => {
    const v = m?.[1]?.match(new RegExp(`${k}:\\s*([\\d.]+)`))?.[1];
    return v ? Number(v) : d;
  };
  return {
    font_size: get("font_size", 10.5),
    leading: get("leading", 0.55),
    margin: get("margin", 0.75),
    spacing: get("spacing", 1),
  };
}

function tomlFor(
  name: string,
  label: string,
  description: string,
  atsSafe: boolean,
  d: ReturnType<typeof defaultsFrom>,
  score: number,
) {
  return [
    `name = ${JSON.stringify(name)}`,
    `label = ${JSON.stringify(label)}`,
    `description = ${JSON.stringify(description)}`,
    `source = "recreated"`,
    `ats_safe = ${atsSafe}`,
    `font_size = ${d.font_size}`,
    `min_font_size = ${Math.min(10, d.font_size)}`,
    `leading = ${d.leading}`,
    `margin = ${d.margin}`,
    `spacing = ${d.spacing}`,
    `similarity = ${score.toFixed(3)}`,
    "",
  ].join("\n");
}

/** Compiles a candidate main.typ against the sample data and scores it against the original page 1. */
export async function evaluateTemplate(
  mainTyp: string,
  ast: ResumeAST,
  originalPng: Buffer,
): Promise<Attempt & { error?: string; fitViolations: string[]; lintIssues: string[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-design-"));
  try {
    fs.writeFileSync(path.join(dir, "main.typ"), mainTyp);
    const d = defaultsFrom(mainTyp);
    fs.writeFileSync(path.join(dir, "template.toml"), tomlFor("candidate", "candidate", "", false, d, 0));
    const t = loadTemplateDir(dir, "recreated");
    const r = await compileTypst({ template: t, data: astToTemplateData(ast), timeoutMs: 20_000 });
    const [png] = await pdfToPngs(r.pdf, { maxPages: 1 });
    const sim = visualSimilarity(originalPng, png!);
    const fit = checkFit(r.markers, ast.meta.page_budget);
    const lint = await lintPdf(r.pdf, ast);
    return {
      mainTyp,
      score: sim.score,
      png: png!,
      atsSafe: lint.coverage === 1 && lint.orderOk,
      pages: r.pages,
      fitViolations: fit.violations.map((v) => v.detail),
      lintIssues: lint.issues.filter((i) => i.severity !== "info").map((i) => i.message),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Saves the best attempt into ~/.headhunter/templates/<name> and proposes it in the gallery. */
export async function saveRecreatedTemplate(args: { name: string; label: string; description: string; best: Attempt }) {
  const dir = path.join(userTemplatesDir(), args.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.typ"), args.best.mainTyp);
  fs.writeFileSync(
    path.join(dir, "template.toml"),
    tomlFor(
      args.name,
      args.label,
      args.description,
      args.best.atsSafe,
      defaultsFrom(args.best.mainTyp),
      args.best.score,
    ),
  );
  fs.copyFileSync(LIB_FILE, path.join(dir, "hh.typ"));
  const preview = await storeArtifact(args.best.png, {
    kind: "template_preview",
    mime: "image/png",
    meta: { template: args.name },
  });
  await getDb()
    .insert(resumeTemplates)
    .values({
      name: args.name,
      kind: "recreated",
      path: dir,
      atsSafe: args.best.atsSafe,
      previewArtifactId: preview.id,
      status: "proposed",
      meta: { label: args.label, description: args.description, similarity: args.best.score },
    })
    .onConflictDoUpdate({
      target: resumeTemplates.name,
      set: {
        path: dir,
        atsSafe: args.best.atsSafe,
        previewArtifactId: preview.id,
        status: "proposed",
        meta: { label: args.label, description: args.description, similarity: args.best.score },
      },
    });
  await publish({ type: "template.proposed", name: args.name, similarity: args.best.score });
  return { dir, previewArtifactId: preview.id };
}

export async function runTemplateDesigner(input: TemplateDesignInput) {
  const art = await getArtifact(input.designArtifactId);
  if (!art) throw new Error("design artifact not found");
  const originalPdf = fs.readFileSync(art.path);
  const originals = await pdfToPngs(originalPdf, { maxPages: 2 });
  if (!originals.length) throw new Error("could not render the design PDF");
  const originalText = (await pdfToText(originalPdf)).slice(0, 6000);
  const ast = await sampleAst();
  const example = fs.readFileSync(path.join(getTemplate("ats-plain").dir, "main.typ"), "utf8");
  const lib = fs.readFileSync(LIB_FILE, "utf8");
  let best: Attempt | null = null;
  let compiles = 0;

  const agent = defineAgent({
    name: "template_designer",
    prompt: prompt("template_designer"),
    output: TemplateDesignResult,
    limits: { maxIterations: 16, maxCostUsd: 4 },
    maxTokens: 32_000,
    stream: true,
    tools: () => [
      tool({
        name: "compile_template",
        description: `Compile a complete main.typ against the resume data. Returns similarity to the original (0..1), fit and ATS-lint results, and an image of your page 1. At most ${MAX_COMPILES} compiles.`,
        input: z.object({ main_typ: z.string().describe("The complete main.typ source") }),
        run: async ({ main_typ }) => {
          if (compiles >= MAX_COMPILES)
            return `Compile limit (${MAX_COMPILES}) reached. Call submit_result; the best attempt (similarity ${best?.score.toFixed(3) ?? "n/a"}) is kept.`;
          compiles++;
          try {
            const r = await evaluateTemplate(main_typ, ast, originals[0]!);
            if (!best || r.score > best.score) best = r;
            return [
              {
                type: "text" as const,
                text: JSON.stringify({
                  compile: compiles,
                  similarity: Number(r.score.toFixed(3)),
                  best: Number(best.score.toFixed(3)),
                  pages: r.pages,
                  fitViolations: r.fitViolations,
                  atsIssues: r.lintIssues,
                }),
              },
              {
                type: "image" as const,
                source: { type: "base64" as const, media_type: "image/png" as const, data: r.png.toString("base64") },
              },
            ];
          } catch (e) {
            return `Compile error: ${(e as { stderr?: string }).stderr?.slice(0, 1500) ?? (e as Error).message}`;
          }
        },
      }),
    ],
    task: async () => {
      const blocks: ContentBlockParam[] = [{ type: "text", text: "Original design, page by page:" }];
      for (const png of originals)
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
        });
      blocks.push({
        type: "text",
        text: [
          `<original_text>\n${originalText}\n</original_text>`,
          `<hh_typ_contract_library>\n${lib}\n</hh_typ_contract_library>`,
          `<example_template name="ats-plain">\n${example}\n</example_template>`,
          `<data_json_preview>\n${JSON.stringify(astToTemplateData(ast)).slice(0, 4000)}\n</data_json_preview>`,
          "Recreate the original design as main.typ. Compile, compare, refine, then submit.",
        ].join("\n\n"),
      });
      return blocks;
    },
  });

  const res = await runAgent(agent, input, { entityRef: { kind: "artifact", id: input.designArtifactId } });
  const chosen = best as Attempt | null;
  if (res.status !== "succeeded" || !chosen) return { ...res, template: null };
  const name = slug(input.name ?? `my-design-${new Date().toISOString().slice(0, 10)}`, 40);
  const saved = await saveRecreatedTemplate({
    name,
    label: res.output!.label,
    description: `${res.output!.description} (${res.output!.fontNotes})`,
    best: chosen,
  });
  return { ...res, template: { name, similarity: chosen.score, ...saved } };
}

registerAgent({
  name: "template_designer",
  description: "A14: recreate the candidate's resume design as a Typst template (proposed into the gallery).",
  input: TemplateDesignInput,
  run: (input) => runTemplateDesigner(input),
});

/** Approve or reject a proposed recreated template. */
export async function decideTemplate(name: string, approve: boolean) {
  await getDb()
    .update(resumeTemplates)
    .set({ status: approve ? "active" : "rejected" })
    .where(eq(resumeTemplates.name, name));
  if (!approve) {
    const dir = path.join(userTemplatesDir(), name);
    if (dir.startsWith(path.join(dataPaths.root(), "templates")) && fs.existsSync(dir)) {
      fs.renameSync(dir, `${dir}.rejected-${Date.now()}`);
    }
  }
  await publish({ type: "template.decided", name, approve });
}
