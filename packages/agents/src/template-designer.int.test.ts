import fs from "node:fs";
import path from "node:path";
import { closeDb, eq, getDb, resumeTemplates, storeArtifact } from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, toolUse } from "@hh/llm/testing/mock-anthropic";
import {
  astToTemplateData,
  compileTypst,
  getTemplate,
  listTemplates,
  parseRmdWithIds,
  RESUME_PKG_DIR,
  userTemplatesDir,
} from "@hh/resume";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_COMPILES, runTemplateDesigner } from "./template-designer";

describe("A14 Template Designer", () => {
  let mock: MockAnthropic;
  beforeEach(async () => {
    await resetTestDb();
    fs.rmSync(userTemplatesDir(), { recursive: true, force: true });
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(closeDb);

  it("compiles candidate templates against the original, keeps the best, and proposes it in the gallery", async () => {
    // The "original design" is the modern template rendering the sample resume.
    const sample = fs.readFileSync(path.join(RESUME_PKG_DIR, "fixtures/sample.rmd"), "utf8");
    const { ast } = parseRmdWithIds(sample);
    const original = await compileTypst({ template: getTemplate("modern"), data: astToTemplateData(ast) });
    const art = await storeArtifact(original.pdf, { kind: "design_upload", mime: "application/pdf" });

    const plain = fs.readFileSync(path.join(getTemplate("ats-plain").dir, "main.typ"), "utf8");
    const modern = fs.readFileSync(path.join(getTemplate("modern").dir, "main.typ"), "utf8");
    mock.push(
      toolUse("compile_template", { main_typ: plain }),
      toolUse("compile_template", { main_typ: '#import "hh.typ": *\n#this is broken(' }),
      toolUse("compile_template", { main_typ: modern }),
      submit({
        label: "My design",
        description: "Teal accent, small caps headings",
        fontNotes: "Source Sans 3 for the original's Avenir",
      }),
    );
    const res = await runTemplateDesigner({ designArtifactId: art.id, name: "my-design" });
    expect(res.status).toBe("succeeded");
    expect(res.template?.name).toBe("my-design");
    expect(res.template!.similarity).toBeGreaterThan(0.95);

    // The model saw the original pages as images, and each compile returned an image of the render.
    const first = mock.messageRequests[0]!.body as any;
    expect(first.messages[0].content.filter((b: any) => b.type === "image").length).toBeGreaterThan(0);
    const second = mock.messageRequests[1]!.body as any;
    const tr = second.messages.at(-1).content[0];
    expect(tr.type).toBe("tool_result");
    expect(tr.content.some((b: any) => b.type === "image")).toBe(true);
    const third = mock.messageRequests[2]!.body as any;
    expect(JSON.stringify(third.messages.at(-1).content)).toContain("Compile error");

    const dir = path.join(userTemplatesDir(), "my-design");
    expect(fs.readFileSync(path.join(dir, "main.typ"), "utf8")).toBe(modern);
    expect(fs.readFileSync(path.join(dir, "template.toml"), "utf8")).toContain('source = "recreated"');
    const [row] = await getDb().select().from(resumeTemplates).where(eq(resumeTemplates.name, "my-design"));
    expect(row).toMatchObject({ kind: "recreated", status: "proposed", atsSafe: true });
    expect(listTemplates().find((t) => t.name === "my-design")?.kind).toBe("recreated");
  });

  it(`caps compiles at ${MAX_COMPILES}`, async () => {
    const sample = fs.readFileSync(path.join(RESUME_PKG_DIR, "fixtures/sample.rmd"), "utf8");
    const { ast } = parseRmdWithIds(sample);
    const original = await compileTypst({ template: getTemplate("compact"), data: astToTemplateData(ast) });
    const art = await storeArtifact(original.pdf, { kind: "design_upload", mime: "application/pdf" });
    const plain = fs.readFileSync(path.join(getTemplate("ats-plain").dir, "main.typ"), "utf8");
    for (let i = 0; i < MAX_COMPILES + 1; i++) mock.push(toolUse("compile_template", { main_typ: plain }));
    mock.push(submit({ label: "x", description: "y", fontNotes: "z" }));
    const res = await runTemplateDesigner({ designArtifactId: art.id, name: "capped" });
    expect(res.status).toBe("succeeded");
    const last = mock.messageRequests.at(-1)!.body as any;
    expect(JSON.stringify(last.messages.at(-1).content)).toContain("Compile limit");
  });
});
