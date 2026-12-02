import { diffWords } from "diff";
import type { Block, Bullet, ResumeAST, ResumeMeta, Section } from "./ast";
import { inlineToPlain } from "./typst";

/**
 * ID-aligned diffs (SPEC §9.7). The AST is flattened into nodes keyed by ID (root → sections → blocks → bullets);
 * nodes are matched by ID, then compared field by field, with a word-level diff inside text fields.
 */
export type NodeKind = "meta" | "section" | "entry" | "paragraph" | "bullets" | "bullet" | "raw_typst";

export interface FlatNode {
  id: string;
  kind: NodeKind;
  parentId: string | null;
  /** Shallow value (children excluded). */
  value: Record<string, unknown>;
  children: string[];
}

export type Flat = Map<string, FlatNode>;
export const ROOT = "__root__";
export const META = "__meta__";

export function flatten(ast: ResumeAST): Flat {
  const m: Flat = new Map();
  m.set(META, {
    id: META,
    kind: "meta",
    parentId: null,
    value: structuredClone(ast.meta) as unknown as Record<string, unknown>,
    children: [],
  });
  m.set(ROOT, { id: ROOT, kind: "section", parentId: null, value: {}, children: ast.sections.map((s) => s.id) });
  for (const s of ast.sections) {
    m.set(s.id, {
      id: s.id,
      kind: "section",
      parentId: ROOT,
      value: { title: s.title, attrs: s.attrs },
      children: s.blocks.map((b) => b.id),
    });
    for (const b of s.blocks) {
      const items: Bullet[] = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : [];
      const { value, kind } = blockValue(b);
      m.set(b.id, { id: b.id, kind, parentId: s.id, value, children: items.map((x) => x.id) });
      for (const it of items)
        m.set(it.id, {
          id: it.id,
          kind: "bullet",
          parentId: b.id,
          value: { text: it.text, attrs: it.attrs },
          children: [],
        });
    }
  }
  return m;
}

function blockValue(b: Block): { value: Record<string, unknown>; kind: NodeKind } {
  switch (b.type) {
    case "entry":
      return { kind: "entry", value: { title: b.title, org: b.org, meta: b.meta, attrs: b.attrs, body: b.body } };
    case "paragraph":
      return { kind: "paragraph", value: { text: b.text, attrs: b.attrs } };
    case "bullets":
      return { kind: "bullets", value: {} };
    case "raw_typst":
      return { kind: "raw_typst", value: { code: b.code } };
  }
}

export function unflatten(m: Flat): ResumeAST {
  const meta = m.get(META)!.value as unknown as ResumeMeta;
  const sections: Section[] = m.get(ROOT)!.children.map((sid) => {
    const s = m.get(sid)!;
    const blocks: Block[] = s.children.map((bid) => {
      const b = m.get(bid)!;
      const kids = b.children.map((cid) => {
        const c = m.get(cid)!;
        return { id: c.id, text: String(c.value.text ?? ""), attrs: (c.value.attrs ?? {}) as Record<string, string> };
      });
      const v = b.value;
      switch (b.kind) {
        case "entry":
          return {
            type: "entry",
            id: b.id,
            title: String(v.title ?? ""),
            org: (v.org as string | null) ?? null,
            meta: (v.meta as string | null) ?? null,
            attrs: (v.attrs ?? {}) as Record<string, string>,
            body: (v.body as string[]) ?? [],
            bullets: kids,
          };
        case "paragraph":
          return {
            type: "paragraph",
            id: b.id,
            text: String(v.text ?? ""),
            attrs: (v.attrs ?? {}) as Record<string, string>,
          };
        case "raw_typst":
          return { type: "raw_typst", id: b.id, code: String(v.code ?? "") };
        default:
          return { type: "bullets", id: b.id, items: kids };
      }
    });
    return {
      id: s.id,
      title: String(s.value.title ?? ""),
      attrs: (s.value.attrs ?? {}) as Record<string, string>,
      blocks,
    };
  });
  return { meta, sections };
}

export interface WordPart {
  type: "eq" | "add" | "del";
  text: string;
}

export interface Hunk {
  /** Stable hunk id: `${op}:${nodeId}`. */
  id: string;
  op: "add" | "remove" | "modify" | "reorder";
  kind: NodeKind;
  nodeId: string;
  parentId: string | null;
  /** add: the sibling the node follows in the new version (null = first child). */
  afterId?: string | null;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** add/remove: the whole subtree. */
  subtree?: FlatNode[];
  fields?: string[];
  words?: WordPart[];
  /** reorder: the new order of the parent's children. */
  order?: string[];
  /** Human summary for the diff view. */
  label: string;
}

/** JSON with sorted object keys (Postgres jsonb does not keep key order). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

const eq = deepEqual;

function subtree(m: Flat, id: string): FlatNode[] {
  const n = m.get(id);
  if (!n) return [];
  return [structuredClone(n), ...n.children.flatMap((c) => subtree(m, c))];
}

function textOf(n: { kind: NodeKind; value: Record<string, unknown> }): string {
  const v = n.value;
  if (n.kind === "entry") return `${v.title ?? ""}${v.org ? ` | ${v.org}` : ""}${v.meta ? ` (${v.meta})` : ""}`;
  if (n.kind === "section") return String(v.title ?? "");
  if (n.kind === "raw_typst") return String(v.code ?? "");
  if (n.kind === "meta") return String((v as { name?: string }).name ?? "");
  return inlineToPlain(String(v.text ?? ""));
}

function words(a: string, b: string): WordPart[] {
  return diffWords(a, b).map((p) => ({ type: p.added ? "add" : p.removed ? "del" : "eq", text: p.value }));
}

function hasAncestorIn(m: Flat, id: string, set: Set<string>): boolean {
  let p = m.get(id)?.parentId;
  while (p) {
    if (set.has(p)) return true;
    p = m.get(p)?.parentId ?? null;
  }
  return false;
}

/** The hunks that turn `a` into `b`. */
export function diffAst(a: ResumeAST, b: ResumeAST): Hunk[] {
  const A = flatten(a);
  const B = flatten(b);
  const hunks: Hunk[] = [];

  const ma = A.get(META)!;
  const mb = B.get(META)!;
  if (!eq(ma.value, mb.value)) {
    const fields = Object.keys({ ...ma.value, ...mb.value }).filter((k) => !eq(ma.value[k], mb.value[k]));
    hunks.push({
      id: `modify:${META}`,
      op: "modify",
      kind: "meta",
      nodeId: META,
      parentId: null,
      before: ma.value,
      after: mb.value,
      fields,
      label: `Front matter: ${fields.join(", ")}`,
    });
  }

  const removed = new Set([...A.keys()].filter((id) => !B.has(id) && id !== ROOT && id !== META));
  const added = new Set([...B.keys()].filter((id) => !A.has(id) && id !== ROOT && id !== META));
  const moved = new Set(
    [...A.keys()].filter(
      (id) => B.has(id) && id !== ROOT && id !== META && A.get(id)!.parentId !== B.get(id)!.parentId,
    ),
  );

  for (const id of [...removed, ...moved]) {
    if (hasAncestorIn(A, id, removed)) continue;
    const n = A.get(id)!;
    hunks.push({
      id: `remove:${id}`,
      op: "remove",
      kind: n.kind,
      nodeId: id,
      parentId: n.parentId,
      before: n.value,
      subtree: subtree(A, id),
      label: `Removed ${n.kind}: ${textOf(n).slice(0, 80)}`,
    });
  }
  for (const id of [...added, ...moved]) {
    if (hasAncestorIn(B, id, added)) continue;
    const n = B.get(id)!;
    const sibs = B.get(n.parentId!)!.children;
    const idx = sibs.indexOf(id);
    hunks.push({
      id: `add:${id}`,
      op: "add",
      kind: n.kind,
      nodeId: id,
      parentId: n.parentId,
      afterId: idx > 0 ? sibs[idx - 1]! : null,
      after: n.value,
      subtree: subtree(B, id),
      label: `Added ${n.kind}: ${textOf(n).slice(0, 80)}`,
    });
  }
  for (const [id, na] of A) {
    if (id === META || id === ROOT) continue;
    const nb = B.get(id);
    if (!nb || moved.has(id)) continue;
    if (!eq(na.value, nb.value)) {
      const fields = Object.keys({ ...na.value, ...nb.value }).filter((k) => !eq(na.value[k], nb.value[k]));
      hunks.push({
        id: `modify:${id}`,
        op: "modify",
        kind: na.kind,
        nodeId: id,
        parentId: nb.parentId,
        before: na.value,
        after: nb.value,
        fields,
        words: words(textOf(na), textOf(nb)),
        label: `Edited ${na.kind}: ${textOf(nb).slice(0, 80)}`,
      });
    }
  }
  // Reorders among children present in both versions under the same parent.
  for (const [id, nb] of B) {
    const na = A.get(id);
    if (!na || nb.children.length < 2) continue;
    const common = nb.children.filter((c) => na.children.includes(c) && !moved.has(c));
    const before = na.children.filter((c) => common.includes(c));
    if (!eq(common, before)) {
      hunks.push({
        id: `reorder:${id}`,
        op: "reorder",
        kind: nb.kind,
        nodeId: id,
        parentId: nb.parentId,
        order: nb.children,
        label: `Reordered items in ${textOf(nb) || "document"}`,
      });
    }
  }
  return hunks;
}

/** Applies hunks (removes, then modifies, then adds, then reorders). Hunks for missing nodes are skipped. */
export function applyHunks(base: ResumeAST, hunks: Hunk[]): ResumeAST {
  const m = flatten(base);
  const drop = (id: string) => {
    const n = m.get(id);
    if (!n) return;
    for (const c of [...n.children]) drop(c);
    m.delete(id);
    const p = n.parentId ? m.get(n.parentId) : undefined;
    if (p) p.children = p.children.filter((c) => c !== id);
  };
  for (const h of hunks.filter((x) => x.op === "remove")) drop(h.nodeId);
  for (const h of hunks.filter((x) => x.op === "modify")) {
    const n = m.get(h.nodeId);
    if (n && h.after) n.value = structuredClone(h.after);
  }
  for (const h of hunks.filter((x) => x.op === "add")) {
    if (!h.subtree?.length || !h.parentId) continue;
    const parent = m.get(h.parentId);
    if (!parent) continue;
    if (m.has(h.nodeId)) drop(h.nodeId);
    for (const n of h.subtree) m.set(n.id, structuredClone(n));
    const at = h.afterId ? parent.children.indexOf(h.afterId) : -1;
    if (h.afterId && at < 0) parent.children.push(h.nodeId);
    else parent.children.splice(at + 1, 0, h.nodeId);
  }
  for (const h of hunks.filter((x) => x.op === "reorder")) {
    const n = m.get(h.nodeId);
    if (!n || !h.order) continue;
    const wanted = h.order.filter((c) => n.children.includes(c));
    const rest = n.children.filter((c) => !wanted.includes(c));
    // Keep children the order doesn't know about after the ones it does.
    n.children = [...wanted, ...rest];
  }
  return unflatten(m);
}

export interface DiffSummary {
  added: number;
  removed: number;
  modified: number;
  reordered: number;
}

export function summarize(hunks: Hunk[]): DiffSummary {
  return {
    added: hunks.filter((h) => h.op === "add").length,
    removed: hunks.filter((h) => h.op === "remove").length,
    modified: hunks.filter((h) => h.op === "modify").length,
    reordered: hunks.filter((h) => h.op === "reorder").length,
  };
}
