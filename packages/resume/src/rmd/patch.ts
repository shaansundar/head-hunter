import { z } from "zod";
import { type Bullet, type EntryBlock, factRefs, isLocked, type ResumeAST, type Section } from "./ast";

/**
 * Tailor patch operations (SPEC §9.8). Agents edit resumes only through these, by node ID. Every op that writes text
 * must cite facts; skills can be reordered or dropped, never added; locked nodes are untouchable.
 */
export const PatchOp = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("reorder"),
    parentId: z.string().describe('"root" for sections, a section id for its blocks, an entry/bullets id for bullets'),
    order: z
      .array(z.string())
      .describe("Child ids in the new order; unlisted children keep their relative order at the end"),
  }),
  z.object({
    op: z.literal("rewrite_bullet"),
    id: z.string(),
    text: z.string().min(3),
    factRefs: z.array(z.string()).min(1).describe("Fact refs (f_xxx) that support every claim in the new text"),
  }),
  z.object({
    op: z.literal("add_bullet_from_fact"),
    entryId: z.string().describe("Entry (or bullets block) to add the bullet to"),
    afterId: z.string().nullable().describe("Insert after this bullet id; null = first"),
    text: z.string().min(3),
    factRefs: z.array(z.string()).min(1),
    prio: z.number().int().min(1).max(5).nullable(),
  }),
  z.object({ op: z.literal("drop_bullet"), id: z.string() }),
  z.object({
    op: z.literal("drop_entry"),
    id: z.string().describe("An entry (a role, project, education row) to leave off this resume, with its bullets"),
  }),
  z.object({
    op: z.literal("drop_section"),
    id: z
      .string()
      .describe("A whole section to leave off (e.g. projects, certifications); not experience or education"),
  }),
  z.object({ op: z.literal("edit_summary"), text: z.string().min(3), factRefs: z.array(z.string()).min(1) }),
  z.object({
    op: z.literal("reorder_skills"),
    order: z.array(z.string()).describe("Skill names, most relevant first (existing skills only)"),
    drop: z.array(z.string()).nullable().describe("Skills to remove for this job (optional)"),
  }),
]);
export type PatchOp = z.infer<typeof PatchOp>;

export interface FactInfo {
  ref: string;
  kind: string;
  verified: boolean;
}

export interface OpResult {
  index: number;
  op: PatchOp["op"];
  ok: boolean;
  error?: string;
  id?: string;
}

type Container =
  | { kind: "entry"; node: EntryBlock; section: Section }
  | { kind: "bullets"; node: { id: string; items: Bullet[] }; section: Section };

function findContainer(ast: ResumeAST, id: string): Container | null {
  for (const s of ast.sections)
    for (const b of s.blocks) {
      if (b.id !== id) continue;
      if (b.type === "entry") return { kind: "entry", node: b, section: s };
      if (b.type === "bullets") return { kind: "bullets", node: b, section: s };
    }
  return null;
}

function findBullet(
  ast: ResumeAST,
  id: string,
): { list: Bullet[]; index: number; section: Section; parent: { id: string; attrs?: Record<string, string> } } | null {
  for (const s of ast.sections)
    for (const b of s.blocks) {
      const list = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : null;
      if (!list) continue;
      const index = list.findIndex((x) => x.id === id);
      if (index >= 0)
        return { list, index, section: s, parent: { id: b.id, attrs: b.type === "entry" ? b.attrs : undefined } };
    }
  return null;
}

const SUMMARY = /^(summary|profile|about|professional summary|overview)$/i;
/** Sections the Tailor may trim inside but never remove whole. */
const CORE = /experience|employment|work history|education/i;
const SKILLS = /skills|technologies|tooling|tech stack/i;

export function skillsSection(ast: ResumeAST): Section | null {
  return ast.sections.find((s) => SKILLS.test(s.title)) ?? null;
}

/** Splits "**Data:** dbt, Airflow, Spark" into its label and skill names. */
export function splitSkillLine(text: string): { label: string; skills: string[] } {
  const m = text.match(/^(\*\*[^*]+\*\*:?\s*|[^:]{1,40}:\s+)?(.*)$/s);
  const label = m?.[1] ?? "";
  const skills = (m?.[2] ?? text)
    .split(/,\s*|\s*·\s*|\s*\|\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { label, skills };
}

/** All skill names on the resume (the Skills section's lines). */
export function resumeSkills(ast: ResumeAST): string[] {
  const s = skillsSection(ast);
  if (!s) return [];
  const out: string[] = [];
  for (const b of s.blocks) {
    if (b.type === "bullets") for (const it of b.items) out.push(...splitSkillLine(it.text).skills);
    if (b.type === "paragraph") out.push(...splitSkillLine(b.text).skills);
  }
  return out;
}

function lockedChain(...attrs: (Record<string, string> | undefined)[]): boolean {
  return attrs.some((a) => a && isLocked(a));
}

let seq = 0;
function newBulletId(ast: ResumeAST, base: string): string {
  const ids = new Set<string>();
  for (const s of ast.sections)
    for (const b of s.blocks) {
      ids.add(b.id);
      const list = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : [];
      for (const x of list) ids.add(x.id);
    }
  let id: string;
  do id = `${base}-t${(++seq).toString(36)}`;
  while (ids.has(id));
  return id;
}

/**
 * Applies ops in order to a copy of the AST. Invalid ops are skipped and reported; valid ones still apply, so the
 * agent gets precise feedback per op.
 */
export function applyPatch(
  input: ResumeAST,
  ops: PatchOp[],
  facts: Map<string, FactInfo>,
): { ast: ResumeAST; results: OpResult[] } {
  const ast = structuredClone(input) as ResumeAST;
  const results: OpResult[] = [];
  const checkRefs = (refs: string[]): string | null => {
    const unknown = refs.filter((r) => !facts.has(r));
    return unknown.length ? `unknown fact refs: ${unknown.join(", ")} (cite only refs from get_facts)` : null;
  };
  const applyOne = (op: PatchOp, index: number): unknown => {
    const fail = (error: string) => results.push({ index, op: op.op, ok: false, error });
    switch (op.op) {
      case "reorder": {
        let children: { id: string }[];
        let set: (next: { id: string }[]) => void;
        if (op.parentId === "root") {
          children = ast.sections;
          set = (n) => {
            ast.sections = n as Section[];
          };
        } else {
          const sec = ast.sections.find((s) => s.id === op.parentId);
          const cont = sec ? null : findContainer(ast, op.parentId);
          if (sec) {
            if (isLocked(sec.attrs)) return fail(`section ${sec.id} is locked`);
            children = sec.blocks;
            set = (n) => {
              sec.blocks = n as Section["blocks"];
            };
          } else if (cont) {
            if (lockedChain(cont.section.attrs, cont.kind === "entry" ? cont.node.attrs : undefined))
              return fail(`${op.parentId} is locked`);
            children = cont.kind === "entry" ? cont.node.bullets : cont.node.items;
            set = (n) => {
              if (cont.kind === "entry") cont.node.bullets = n as Bullet[];
              else cont.node.items = n as Bullet[];
            };
          } else return fail(`no section, entry or bullets block with id ${op.parentId}`);
        }
        const byId = new Map(children.map((c) => [c.id, c]));
        const unknown = op.order.filter((id) => !byId.has(id));
        if (unknown.length) return fail(`not children of ${op.parentId}: ${unknown.join(", ")}`);
        const listed = op.order.map((id) => byId.get(id)!);
        set([...listed, ...children.filter((c) => !op.order.includes(c.id))]);
        return results.push({ index, op: op.op, ok: true });
      }
      case "rewrite_bullet": {
        const f = findBullet(ast, op.id);
        if (!f) return fail(`no bullet ${op.id}`);
        const b = f.list[f.index]!;
        if (lockedChain(f.section.attrs, f.parent.attrs, b.attrs)) return fail(`bullet ${op.id} is locked`);
        if (SKILLS.test(f.section.title)) return fail("skills lines change only through reorder_skills");
        const bad = checkRefs(op.factRefs);
        if (bad) return fail(bad);
        f.list[f.index] = { ...b, text: op.text.trim(), attrs: { ...b.attrs, fact: op.factRefs.join(",") } };
        return results.push({ index, op: op.op, ok: true, id: op.id });
      }
      case "add_bullet_from_fact": {
        const c = findContainer(ast, op.entryId);
        if (!c) return fail(`no entry or bullets block ${op.entryId}`);
        if (lockedChain(c.section.attrs, c.kind === "entry" ? c.node.attrs : undefined))
          return fail(`${op.entryId} is locked`);
        if (SKILLS.test(c.section.title))
          return fail("skills change only through reorder_skills; a new skill needs a fact and the user");
        const bad = checkRefs(op.factRefs);
        if (bad) return fail(bad);
        const list = c.kind === "entry" ? c.node.bullets : c.node.items;
        const at = op.afterId === null ? 0 : list.findIndex((x) => x.id === op.afterId) + 1;
        if (op.afterId !== null && at === 0) return fail(`no bullet ${op.afterId} in ${op.entryId}`);
        const id = newBulletId(ast, op.entryId);
        const attrs: Record<string, string> = { fact: op.factRefs.join(",") };
        if (op.prio) attrs.prio = String(op.prio);
        list.splice(at, 0, { id, text: op.text.trim(), attrs });
        return results.push({ index, op: op.op, ok: true, id });
      }
      case "drop_bullet": {
        const f = findBullet(ast, op.id);
        if (!f) return fail(`no bullet ${op.id}`);
        if (lockedChain(f.section.attrs, f.parent.attrs, f.list[f.index]!.attrs))
          return fail(`bullet ${op.id} is locked`);
        f.list.splice(f.index, 1);
        return results.push({ index, op: op.op, ok: true, id: op.id });
      }
      case "drop_entry": {
        const c = findContainer(ast, op.id);
        if (!c || c.kind !== "entry") return fail(`no entry ${op.id}`);
        if (lockedChain(c.section.attrs, c.node.attrs, ...c.node.bullets.map((b) => b.attrs)))
          return fail(`entry ${op.id} is locked (or holds a locked bullet)`);
        c.section.blocks = c.section.blocks.filter((b) => b.id !== op.id);
        // A section left with no blocks would print a bare heading: it goes too, unless it is a core section.
        if (!c.section.blocks.length) {
          if (CORE.test(c.section.title)) return fail(`dropping ${op.id} would empty the ${c.section.title} section`);
          ast.sections = ast.sections.filter((x) => x.id !== c.section.id);
        }
        return results.push({ index, op: op.op, ok: true, id: op.id });
      }
      case "drop_section": {
        const sec = ast.sections.find((x) => x.id === op.id);
        if (!sec) return fail(`no section ${op.id}`);
        if (CORE.test(sec.title) || SUMMARY.test(sec.title.trim()))
          return fail(`${sec.title} can be trimmed but not removed (drop entries or bullets, or edit the summary)`);
        const locked =
          isLocked(sec.attrs) ||
          sec.blocks.some(
            (b) =>
              ("attrs" in b && b.attrs && isLocked(b.attrs)) ||
              (b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : []).some((x) => isLocked(x.attrs)),
          );
        if (locked) return fail(`section ${op.id} is locked (or holds a locked item)`);
        ast.sections = ast.sections.filter((x) => x.id !== op.id);
        return results.push({ index, op: op.op, ok: true, id: op.id });
      }
      case "edit_summary": {
        const sec = ast.sections.find((s) => SUMMARY.test(s.title.trim()));
        const para = sec?.blocks.find((b) => b.type === "paragraph");
        if (!sec || !para || para.type !== "paragraph") return fail("the resume has no Summary paragraph to edit");
        if (lockedChain(sec.attrs, para.attrs)) return fail("the summary is locked");
        const bad = checkRefs(op.factRefs);
        if (bad) return fail(bad);
        para.text = op.text.trim();
        para.attrs = { ...para.attrs, fact: op.factRefs.join(",") };
        return results.push({ index, op: op.op, ok: true, id: para.id });
      }
      case "reorder_skills": {
        const sec = skillsSection(ast);
        if (!sec) return fail("the resume has no Skills section");
        if (isLocked(sec.attrs)) return fail("the skills section is locked");
        const existing = resumeSkills(ast).map((s) => s.toLowerCase());
        const unknown = [...op.order, ...(op.drop ?? [])].filter((s) => !existing.includes(s.toLowerCase()));
        if (unknown.length)
          return fail(`not on the resume (skills can't be added by the Tailor): ${unknown.join(", ")}`);
        const rank = (s: string) => {
          const i = op.order.findIndex((o) => o.toLowerCase() === s.toLowerCase());
          return i < 0 ? 1e6 : i;
        };
        const dropped = new Set((op.drop ?? []).map((d) => d.toLowerCase()));
        for (const b of sec.blocks) {
          if (b.type !== "bullets") continue;
          for (const it of b.items) {
            if (isLocked(it.attrs)) continue;
            const { label, skills } = splitSkillLine(it.text);
            const kept = skills.filter((s) => !dropped.has(s.toLowerCase()));
            kept.sort((a, c) => rank(a) - rank(c));
            it.text = `${label}${kept.join(", ")}`;
          }
          const best = (it: Bullet) => Math.min(...splitSkillLine(it.text).skills.map(rank), 1e6);
          b.items = b.items.filter((it) => splitSkillLine(it.text).skills.length > 0 || isLocked(it.attrs));
          b.items.sort((x, y) => (isLocked(x.attrs) || isLocked(y.attrs) ? 0 : best(x) - best(y)));
        }
        return results.push({ index, op: op.op, ok: true });
      }
    }
  };
  ops.forEach((op, index) => {
    applyOne(op, index);
  });
  return { ast, results };
}

/** Plain text of every claim-bearing node with its fact refs (input to the Truth Auditor). */
export function claimNodes(ast: ResumeAST): { id: string; section: string; text: string; factRefs: string[] }[] {
  const out: { id: string; section: string; text: string; factRefs: string[] }[] = [];
  for (const s of ast.sections)
    for (const b of s.blocks) {
      if (b.type === "paragraph") out.push({ id: b.id, section: s.title, text: b.text, factRefs: factRefs(b.attrs) });
      if (b.type === "entry") {
        out.push({
          id: b.id,
          section: s.title,
          text: [b.title, b.org, b.meta].filter(Boolean).join(" | "),
          factRefs: factRefs(b.attrs),
        });
        for (const bl of b.bullets)
          out.push({ id: bl.id, section: s.title, text: bl.text, factRefs: factRefs(bl.attrs) });
      }
      if (b.type === "bullets")
        for (const it of b.items)
          out.push({ id: it.id, section: s.title, text: it.text, factRefs: factRefs(it.attrs) });
    }
  return out;
}
