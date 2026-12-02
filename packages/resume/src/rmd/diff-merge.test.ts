import { describe, expect, it } from "vitest";
import type { ResumeAST } from "./ast";
import { applyHunks, diffAst } from "./diff";
import { merge3, resolveConflicts } from "./merge";
import { parseRmdWithIds } from "./parse";

const BASE = `---
name: Priya Raman
template: ats-plain
page_budget: 1
---
## Summary {#summary}
Data engineer with 8 years. {#summary-text}

## Experience {#experience}
### Senior Data Engineer | Northwind {#exp-nw}
:: Bengaluru · 2021 – Present
- Cut warehouse cost 38% by migrating to dbt. {#b1 fact=f_1 prio=1}
- Led a team of 4. {#b2 fact=f_2 prio=2}
- Built a Kafka pipeline. {#b3 fact=f_3 prio=3}

## Skills {#skills}
- **Data:** dbt, Spark {#sk1}
`;

const ast = (s: string) => parseRmdWithIds(s).ast;
const edit = (a: ResumeAST, fn: (x: ResumeAST) => void) => {
  const c = structuredClone(a);
  fn(c);
  return c;
};
const entry = (a: ResumeAST) => {
  const e = a.sections[1]!.blocks[0]!;
  if (e.type !== "entry") throw new Error("entry expected");
  return e;
};

describe("ID-aligned diff", () => {
  const base = ast(BASE);

  it("finds modifies with word-level parts, adds, removes and reorders", () => {
    const b = edit(base, (x) => {
      const e = entry(x);
      e.bullets[0]!.text = "Cut warehouse cost 38% by migrating 120 DAGs to dbt and Snowflake.";
      e.bullets.splice(1, 1); // remove b2
      e.bullets.push({ id: "b4", text: "Mentored 3 engineers.", attrs: { fact: "f_4" } });
      e.bullets.reverse(); // b4, b3, b1
    });
    const hunks = diffAst(base, b);
    const ops = hunks.map((h) => h.id).sort();
    expect(ops).toEqual(["add:b4", "modify:b1", "remove:b2", "reorder:exp-nw"].sort());
    const mod = hunks.find((h) => h.id === "modify:b1")!;
    expect(mod.words!.filter((w) => w.type === "add").map((w) => w.text.trim())).toContain("120 DAGs");
    expect(applyHunks(base, hunks)).toEqual(b);
  });

  it("applies a subset of hunks (accept/reject per hunk)", () => {
    const b = edit(base, (x) => {
      entry(x).bullets[0]!.text = "New text";
      (x.sections[0]!.blocks[0] as { text: string }).text = "New summary";
    });
    const hunks = diffAst(base, b);
    const onlySummary = applyHunks(
      base,
      hunks.filter((h) => h.nodeId === "summary-text"),
    );
    expect((onlySummary.sections[0]!.blocks[0] as { text: string }).text).toBe("New summary");
    expect(entry(onlySummary).bullets[0]!.text).toContain("38%");
  });

  it("treats moves between parents as remove + add", () => {
    const b = edit(base, (x) => {
      const bullet = entry(x).bullets.splice(2, 1)[0]!;
      const skills = x.sections[2]!.blocks[0]!;
      if (skills.type === "bullets") skills.items.push(bullet);
    });
    const hunks = diffAst(base, b);
    expect(hunks.map((h) => h.id).sort()).toEqual(["add:b3", "remove:b3"]);
    expect(applyHunks(base, hunks)).toEqual(b);
  });

  it("detects front matter changes", () => {
    const b = edit(base, (x) => {
      x.meta.template = "modern";
    });
    const h = diffAst(base, b);
    expect(h).toHaveLength(1);
    expect(h[0]!.fields).toEqual(["template"]);
  });
});

describe("push to parent and 3-way rebase", () => {
  const base = ast(BASE);

  it("pushes one fork hunk to a parent that changed elsewhere", () => {
    const fork = edit(base, (x) => {
      entry(x).bullets[1]!.text = "Led a team of 4 engineers shipping the metrics layer.";
    });
    const parentHead = edit(base, (x) => {
      (x.sections[0]!.blocks[0] as { text: string }).text = "Updated summary.";
    });
    const hunk = diffAst(base, fork).find((h) => h.nodeId === "b2")!;
    const pushed = applyHunks(parentHead, [hunk]);
    expect(entry(pushed).bullets[1]!.text).toContain("metrics layer");
    expect((pushed.sections[0]!.blocks[0] as { text: string }).text).toBe("Updated summary.");
  });

  it("merges non-overlapping changes cleanly", () => {
    const ours = edit(base, (x) => {
      entry(x).bullets[0]!.text = "Fork wording for b1.";
      entry(x).bullets.push({ id: "b9", text: "Fork-only bullet.", attrs: {} });
    });
    const theirs = edit(base, (x) => {
      entry(x).bullets[2]!.text = "Parent improved b3.";
      entry(x).meta = "Bengaluru · Mar 2021 – Present";
    });
    const r = merge3(base, ours, theirs);
    expect(r.conflicts).toEqual([]);
    const e = entry(r.ast);
    expect(e.bullets.map((b) => b.text)).toEqual([
      "Fork wording for b1.",
      "Led a team of 4.",
      "Parent improved b3.",
      "Fork-only bullet.",
    ]);
    expect(e.meta).toBe("Bengaluru · Mar 2021 – Present");
  });

  it("merges different fields of the same node and flags the same field edited differently", () => {
    const ours = edit(base, (x) => {
      entry(x).bullets[0]!.text = "Ours text";
    });
    const theirs = edit(base, (x) => {
      entry(x).bullets[0]!.attrs = { fact: "f_1", prio: "2" };
      entry(x).bullets[1]!.text = "Theirs b2";
    });
    const clean = merge3(base, ours, theirs);
    expect(clean.conflicts).toEqual([]);
    expect(entry(clean.ast).bullets[0]).toMatchObject({ text: "Ours text", attrs: { prio: "2" } });

    const theirs2 = edit(base, (x) => {
      entry(x).bullets[0]!.text = "Theirs text";
    });
    const r = merge3(base, ours, theirs2);
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatchObject({
      kind: "edit_edit",
      nodeId: "b1",
      field: "text",
      ours: "Ours text",
      theirs: "Theirs text",
    });
    expect(entry(r.ast).bullets[0]!.text).toBe("Theirs text");
    const resolved = resolveConflicts(r.ast, r.conflicts, { [r.conflicts[0]!.id]: "ours" });
    expect(entry(resolved).bullets[0]!.text).toBe("Ours text");
  });

  it("flags edit-vs-remove in both directions and can restore or drop the node", () => {
    const ours = edit(base, (x) => {
      entry(x).bullets[2]!.text = "Fork edited b3";
      entry(x).bullets.splice(1, 1); // fork removes b2
    });
    const theirs = edit(base, (x) => {
      entry(x).bullets.splice(2, 1); // parent removes b3
      entry(x).bullets[1]!.text = "Parent edited b2";
    });
    const r = merge3(base, ours, theirs);
    const kinds = r.conflicts.map((c) => `${c.kind}:${c.nodeId}`).sort();
    expect(kinds).toEqual(["edit_remove:b3", "remove_edit:b2"]);
    // default (theirs): b3 stays removed, b2 stays with the parent's edit
    expect(entry(r.ast).bullets.map((b) => b.id)).toEqual(["b1", "b2"]);
    const all = Object.fromEntries(r.conflicts.map((c) => [c.id, "ours" as const]));
    const resolved = resolveConflicts(r.ast, r.conflicts, all);
    expect(entry(resolved).bullets.map((b) => b.id)).toEqual(["b1", "b3"]);
    expect(entry(resolved).bullets[1]!.text).toBe("Fork edited b3");
  });
});
