import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTypst } from "./compiler";
import { parseRmdWithIds } from "./rmd/parse";
import { astToTemplateData } from "./rmd/typst";
import { getTemplate } from "./templates";
import { pdfToPngs, visualSimilarity } from "./visual";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.join(here, "../fixtures/sample.rmd"), "utf8");

describe("visual similarity", () => {
  it("scores identical renders 1, a different layout clearly lower, and the same design with edits in between", async () => {
    const { ast } = parseRmdWithIds(SAMPLE);
    const render = async (name: string, a = ast) =>
      (
        await pdfToPngs((await compileTypst({ template: getTemplate(name), data: astToTemplateData(a) })).pdf, {
          maxPages: 1,
        })
      )[0]!;
    const plain = await render("ats-plain");
    const plain2 = await render("ats-plain");
    const academic = await render("academic");
    const edited = structuredClone(ast);
    edited.sections[0]!.blocks[0] = { type: "paragraph", id: "summary-text", text: "A shorter summary.", attrs: {} };
    const plainEdited = await render("ats-plain", edited);

    const same = visualSimilarity(plain, plain2);
    const diff = visualSimilarity(plain, academic);
    const near = visualSimilarity(plain, plainEdited);
    expect(same.score).toBe(1);
    expect(diff.score).toBeLessThan(0.6);
    expect(near.score).toBeGreaterThan(diff.score);
  });
});
