import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRmd } from "./parse";
import { applyPatch, claimNodes, type FactInfo, resumeSkills } from "./patch";
import { serializeRmd } from "./serialize";

const SAMPLE = fs.readFileSync(path.join(__dirname, "../../fixtures/sample.rmd"), "utf8");
const base = () => parseRmd(SAMPLE).ast;
const facts = new Map<string, FactInfo>(
  ["f_aaa001", "f_aaa002", "f_aaa003", "f_aaa005", "f_aaa008", "f_new001"].map((r) => [
    r,
    { ref: r, kind: "achievement", verified: true },
  ]),
);

describe("resume patch ops", () => {
  it("reorders, rewrites with facts, adds from facts, drops and edits the summary", () => {
    const { ast, results } = applyPatch(
      base(),
      [
        { op: "reorder", parentId: "exp-northwind", order: ["b-nw-3", "b-nw-1"] },
        {
          op: "rewrite_bullet",
          id: "b-nw-2",
          text: "Led 4 engineers to ship the self-serve metrics layer for 300+ analysts.",
          factRefs: ["f_aaa002"],
        },
        {
          op: "add_bullet_from_fact",
          entryId: "exp-northwind",
          afterId: "b-nw-1",
          text: "Mentored two analysts into analytics engineers.",
          factRefs: ["f_new001"],
          prio: 2,
        },
        { op: "drop_bullet", id: "b-fa-1" },
        {
          op: "edit_summary",
          text: "Data engineer moving into analytics engineering; built a metrics layer for 300+ analysts.",
          factRefs: ["f_aaa002"],
        },
        { op: "reorder", parentId: "root", order: ["summary", "skills"] },
      ],
      facts,
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const nw = ast.sections.find((s) => s.id === "experience")!.blocks[0]!;
    expect(nw.type === "entry" && nw.bullets.map((b) => b.id)).toEqual(["b-nw-3", "b-nw-1", results[2]!.id, "b-nw-2"]);
    expect(nw.type === "entry" && nw.bullets[2]!.attrs).toEqual({ fact: "f_new001", prio: "2" });
    expect(ast.sections.map((s) => s.id)).toEqual(["summary", "skills", "experience", "education"]);
    expect(claimNodes(ast).find((c) => c.id === "summary-text")!.factRefs).toEqual(["f_aaa002"]);
    // Round-trips through RMD.
    expect(parseRmd(serializeRmd(ast)).ast).toEqual(ast);
  });

  it("drops whole entries and sections to fit, never the core sections or anything locked (ADR 011)", () => {
    const { ast, results } = applyPatch(
      base(),
      [
        { op: "drop_entry", id: "exp-fabrikam" },
        { op: "drop_entry", id: "edu-anna" },
        { op: "drop_section", id: "skills" },
        { op: "drop_section", id: "experience" },
        { op: "drop_section", id: "summary" },
        { op: "drop_entry", id: "nope" },
      ],
      facts,
    );
    expect(results.map((r) => r.ok)).toEqual([true, false, true, false, false, false]);
    expect(results[1]!.error).toMatch(/empty the Education section/);
    expect(ast.sections.map((s) => s.id)).toEqual(["summary", "experience", "education"]);
    const exp = ast.sections.find((s) => s.id === "experience")!;
    expect(exp.blocks.map((b) => b.id)).not.toContain("exp-fabrikam");

    const locked = SAMPLE.replace("{#b-fa-1 fact=f_aaa006 prio=4}", "{#b-fa-1 fact=f_aaa006 prio=4 lock=true}");
    const r2 = applyPatch(parseRmd(locked).ast, [{ op: "drop_entry", id: "exp-fabrikam" }], facts);
    expect(r2.results[0]!.ok).toBe(false);
  });

  it("rejects unknown facts, locked nodes, and skill additions; valid ops still apply", () => {
    const src = SAMPLE.replace("{#b-nw-1 fact=f_aaa001 prio=1}", "{#b-nw-1 fact=f_aaa001 prio=1 lock=true}");
    const { ast, results } = applyPatch(
      parseRmd(src).ast,
      [
        { op: "rewrite_bullet", id: "b-nw-1", text: "Changed a locked bullet", factRefs: ["f_aaa001"] },
        {
          op: "rewrite_bullet",
          id: "b-nw-3",
          text: "Ran Kubernetes clusters for the fraud pipeline",
          factRefs: ["f_made_up"],
        },
        {
          op: "add_bullet_from_fact",
          entryId: "skills",
          afterId: null,
          text: "Kubernetes",
          factRefs: ["f_aaa008"],
          prio: null,
        },
        { op: "rewrite_bullet", id: "sk-data", text: "**Data:** dbt, Kubernetes", factRefs: ["f_aaa008"] },
        { op: "reorder_skills", order: ["Kubernetes", "dbt"], drop: null },
        { op: "drop_bullet", id: "b-co-1" },
      ],
      facts,
    );
    expect(results.map((r) => r.ok)).toEqual([false, false, false, false, false, true]);
    expect(results[0]!.error).toContain("locked");
    expect(results[1]!.error).toContain("unknown fact refs: f_made_up");
    expect(results[4]!.error).toContain("Kubernetes");
    expect(resumeSkills(ast)).not.toContain("Kubernetes");
  });

  it("reorders and drops skills without adding any", () => {
    const { ast, results } = applyPatch(
      base(),
      [{ op: "reorder_skills", order: ["Snowflake", "dbt", "SQL"], drop: ["Redshift", "Scala"] }],
      facts,
    );
    expect(results[0]!.ok).toBe(true);
    const lines = ast.sections.find((s) => s.id === "skills")!.blocks[0]!;
    expect(lines.type === "bullets" && lines.items.map((i) => i.text)).toEqual([
      "**Data:** Snowflake, dbt, Airflow, Spark, Kafka",
      "**Languages:** SQL, Python",
      "**Cloud:** AWS, GCP",
    ]);
    expect(new Set(resumeSkills(ast))).toEqual(
      new Set(resumeSkills(base()).filter((s) => !["Redshift", "Scala"].includes(s))),
    );
  });
});
