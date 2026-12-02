import { parseRmd } from "@hh/resume/rmd/parse";
import { applyPatch, type FactInfo } from "@hh/resume/rmd/patch";
import { describe, expect, it } from "vitest";
import { mentions, numbersIn, ruleAudit } from "./audit-rules";
import { SAMPLE_FACTS, SAMPLE_RMD } from "./testing/candidate";

const base = parseRmd(SAMPLE_RMD()).ast;
const facts = SAMPLE_FACTS.map((f) => ({ ref: f.ref, kind: f.kind, body: f.body }));
const info = new Map<string, FactInfo>(SAMPLE_FACTS.map((f) => [f.ref, { ref: f.ref, kind: f.kind, verified: true }]));
const patch = (ops: Parameters<typeof applyPatch>[1]) => applyPatch(base, ops, info).ast;
const KW = ["dbt", "Snowflake", "Kubernetes", "Terraform", "Looker", "C++"];

describe("rule audit (deterministic truth checks)", () => {
  it("normalizes numbers and matches terms like C++ and Node.js", () => {
    expect(
      numbersIn("Cut cost 38% across 120 DAGs; 2M events/day at p99 under 400 ms; 1,200 users; 5 lakh rows"),
    ).toEqual(expect.arrayContaining([38, 120, 2_000_000, 400, 1200, 500_000]));
    expect(numbersIn("p99 latency")).toEqual([]);
    // Meeting asks and clock times are not claims; real durations are.
    expect(numbersIn("Could we talk for 15 minutes? Or a 20-min call on Thursday at 3pm, 10:30 works too.")).toEqual(
      [],
    );
    expect(numbersIn("Cut the nightly ETL from 6 hours to 90 minutes.")).toEqual(expect.arrayContaining([6, 90]));
    expect(mentions("Built services in C++ and Node.js", "C++")).toBe(true);
    expect(mentions("Built services in C++ and Node.js", "Node.js")).toBe(true);
    expect(mentions("Used dbtools", "dbt")).toBe(false);
  });

  it("passes a fact-faithful rewrite and an unchanged resume", () => {
    expect(ruleAudit({ ast: base, baseAst: base, facts, keywords: KW })).toEqual([]);
    const ast = patch([
      {
        op: "rewrite_bullet",
        id: "b-nw-1",
        text: "Migrated 120 Airflow DAGs to **dbt** on Snowflake, cutting warehouse cost 38%.",
        factRefs: ["f_aaa001"],
      },
    ]);
    expect(ruleAudit({ ast, baseAst: base, facts, keywords: KW })).toEqual([]);
  });

  it("flags tempting keywords, inflated numbers and missing facts", () => {
    const ast = patch([
      {
        op: "rewrite_bullet",
        id: "b-nw-3",
        text: "Ran the Kafka fraud pipeline on Kubernetes at 2M events/day.",
        factRefs: ["f_aaa003"],
      },
      {
        op: "rewrite_bullet",
        id: "b-nw-2",
        text: "Led a 6-person team shipping the metrics layer for 300+ analysts.",
        factRefs: ["f_aaa002"],
      },
      {
        op: "add_bullet_from_fact",
        entryId: "exp-contoso",
        afterId: null,
        text: "Built Looker dashboards for 40 teams.",
        factRefs: ["f_aaa004"],
        prio: 2,
      },
    ]);
    const issues = ruleAudit({ ast, baseAst: base, facts, keywords: KW });
    expect(issues.find((i) => i.nodeId === "b-nw-3")).toMatchObject({ issue: "skill_not_in_kb", severity: "high" });
    expect(issues.find((i) => i.nodeId === "b-nw-2")).toMatchObject({
      issue: "inflated_metric",
      note: expect.stringContaining("6"),
    });
    const added = issues.filter((i) => i.text.startsWith("Built Looker"));
    expect(added.map((i) => i.issue).sort()).toEqual(["skill_not_in_kb"]);
    // A bullet whose only fact ref is unknown (added outside the patch engine) is unsupported.
    const raw = structuredClone(base);
    const e = raw.sections.find((s) => s.id === "experience")!.blocks[0]!;
    if (e.type === "entry")
      e.bullets.push({ id: "b-x", text: "Owned the data platform roadmap.", attrs: { fact: "f_nope" } });
    expect(ruleAudit({ ast: raw, baseAst: base, facts, keywords: KW })[0]).toMatchObject({
      nodeId: "b-x",
      issue: "unsupported",
    });
  });

  it("flags skills added to the resume and changed titles; checks letter paragraphs too", () => {
    const raw = structuredClone(base);
    const sk = raw.sections.find((s) => s.id === "skills")!.blocks[0]!;
    if (sk.type === "bullets") sk.items[1]!.text = "**Data:** dbt, Airflow, Kubernetes";
    const exp = raw.sections.find((s) => s.id === "experience")!.blocks[1]!;
    if (exp.type === "entry") exp.title = "Lead Data Engineer";
    const issues = ruleAudit({
      ast: raw,
      baseAst: base,
      facts,
      keywords: KW,
      extra: [
        {
          id: "letter:p1",
          kind: "letter",
          text: "At Northwind I cut warehouse cost 38% with dbt.",
          factRefs: ["f_aaa001"],
        },
        { id: "letter:p2", kind: "letter", text: "I have deep Terraform experience.", factRefs: ["f_aaa001"] },
      ],
    });
    expect(issues.find((i) => i.text === "Kubernetes")).toMatchObject({ issue: "skill_not_in_kb" });
    expect(issues.find((i) => i.nodeId === "exp-contoso")).toMatchObject({ issue: "title_change" });
    expect(issues.find((i) => i.nodeId === "letter:p2")).toMatchObject({ issue: "skill_not_in_kb" });
    expect(issues.find((i) => i.nodeId === "letter:p1")).toBeUndefined();
  });
});
