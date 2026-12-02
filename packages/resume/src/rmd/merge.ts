import type { ResumeAST } from "./ast";
import { applyHunks, deepEqual, diffAst, type FlatNode, flatten, type Hunk, unflatten } from "./diff";

/**
 * 3-way merge on the AST keyed by ID (SPEC §9.7 rebase). The fork's own changes (base → ours) are replayed onto
 * the parent's new head (theirs). Overlapping edits become conflicts; by default the parent's version is kept
 * and the UI lets the user pick "ours" per conflict.
 */
export interface Conflict {
  id: string;
  nodeId: string;
  kind: "edit_edit" | "edit_remove" | "remove_edit" | "add_add";
  field?: string;
  base?: unknown;
  ours?: unknown;
  theirs?: unknown;
  /** For restoring a node the parent removed: the fork's subtree and position. */
  oursSubtree?: FlatNode[];
  parentId?: string | null;
  afterId?: string | null;
  /** Preceding siblings in the base order, nearest first (to restore position even if afterId is gone). */
  precedingIds?: string[];
  label: string;
}

export interface MergeResult {
  ast: ResumeAST;
  conflicts: Conflict[];
  applied: string[];
}

const eq = deepEqual;

export function merge3(base: ResumeAST, ours: ResumeAST, theirs: ResumeAST): MergeResult {
  const oursH = diffAst(base, ours);
  const theirsH = diffAst(base, theirs);
  const theirsBy = new Map(theirsH.map((h) => [h.id, h]));
  const T = flatten(theirs);
  const conflicts: Conflict[] = [];
  const replay: Hunk[] = [];

  const theirsRemoved = new Set(
    theirsH.filter((h) => h.op === "remove").flatMap((h) => (h.subtree ?? []).map((n) => n.id)),
  );
  const theirsModified = new Map(theirsH.filter((h) => h.op === "modify").map((h) => [h.nodeId, h]));

  for (const h of oursH) {
    if (h.op === "modify") {
      if (theirsRemoved.has(h.nodeId)) {
        const baseFlat = flatten(base);
        const node = baseFlat.get(h.nodeId);
        const sibs = node?.parentId ? (baseFlat.get(node.parentId)?.children ?? []) : [];
        const idx = sibs.indexOf(h.nodeId);
        conflicts.push({
          id: `conflict:${h.nodeId}`,
          nodeId: h.nodeId,
          kind: "edit_remove",
          base: h.before,
          ours: h.after,
          theirs: null,
          oursSubtree: flatten(ours).has(h.nodeId) ? collect(flatten(ours), h.nodeId) : undefined,
          parentId: node?.parentId ?? null,
          afterId: idx > 0 ? sibs[idx - 1] : null,
          precedingIds: sibs.slice(0, Math.max(0, idx)).reverse(),
          label: `You edited "${h.label}" but the parent removed it`,
        });
        continue;
      }
      const t = theirsModified.get(h.nodeId);
      if (!t) {
        replay.push(h);
        continue;
      }
      // Field-level merge: take each side's changed fields; same field changed differently = conflict.
      const merged = { ...(t.after ?? {}) };
      const before = h.before ?? {};
      for (const f of h.fields ?? []) {
        const oursV = h.after?.[f];
        const theirsChanged = (t.fields ?? []).includes(f);
        if (!theirsChanged || eq(t.after?.[f], oursV)) merged[f] = oursV;
        else {
          conflicts.push({
            id: `conflict:${h.nodeId}:${f}`,
            nodeId: h.nodeId,
            kind: "edit_edit",
            field: f,
            base: before[f],
            ours: oursV,
            theirs: t.after?.[f],
            label: `Both edited ${h.kind} "${h.nodeId}" (${f})`,
          });
        }
      }
      replay.push({ ...h, after: merged });
      continue;
    }
    if (h.op === "remove") {
      const t = theirsModified.get(h.nodeId);
      const descendantsEdited = (h.subtree ?? []).some((n) => n.id !== h.nodeId && theirsModified.has(n.id));
      if (t || descendantsEdited) {
        conflicts.push({
          id: `conflict:${h.nodeId}`,
          nodeId: h.nodeId,
          kind: "remove_edit",
          base: h.before,
          ours: null,
          theirs: T.get(h.nodeId)?.value,
          label: `You removed ${h.kind} "${h.nodeId}" but the parent edited it`,
        });
        continue;
      }
      replay.push(h);
      continue;
    }
    if (h.op === "add") {
      const t = theirsBy.get(h.id);
      if (t && !eq(t.subtree, h.subtree)) {
        conflicts.push({
          id: `conflict:${h.nodeId}`,
          nodeId: h.nodeId,
          kind: "add_add",
          ours: h.after,
          theirs: t.after,
          oursSubtree: h.subtree,
          parentId: h.parentId,
          afterId: h.afterId,
          label: `Both added "${h.nodeId}" differently`,
        });
        continue;
      }
      if (!t) replay.push(h);
      continue;
    }
    // reorder: the fork's ordering wins (it is the more specific document)
    replay.push(h);
  }
  return { ast: applyHunks(theirs, replay), conflicts, applied: replay.map((h) => h.id) };
}

function collect(m: ReturnType<typeof flatten>, id: string): FlatNode[] {
  const n = m.get(id);
  if (!n) return [];
  return [structuredClone(n), ...n.children.flatMap((c) => collect(m, c))];
}

/** Applies the user's choices ("ours" | "theirs", default theirs) to a merge result. */
export function resolveConflicts(
  merged: ResumeAST,
  conflicts: Conflict[],
  choices: Record<string, "ours" | "theirs">,
): ResumeAST {
  const m = flatten(merged);
  for (const c of conflicts) {
    if ((choices[c.id] ?? "theirs") !== "ours") continue;
    switch (c.kind) {
      case "edit_edit": {
        const n = m.get(c.nodeId);
        if (n && c.field) n.value = { ...n.value, [c.field]: c.ours };
        break;
      }
      case "remove_edit": {
        const n = m.get(c.nodeId);
        if (!n) break;
        const drop = (id: string) => {
          const x = m.get(id);
          if (!x) return;
          for (const ch of x.children) drop(ch);
          m.delete(id);
        };
        const p = n.parentId ? m.get(n.parentId) : undefined;
        if (p) p.children = p.children.filter((x) => x !== c.nodeId);
        drop(c.nodeId);
        break;
      }
      case "edit_remove":
      case "add_add": {
        if (!c.oursSubtree?.length || !c.parentId) break;
        const parent = m.get(c.parentId);
        if (!parent) break;
        for (const n of c.oursSubtree) m.set(n.id, structuredClone(n));
        parent.children = parent.children.filter((x) => x !== c.nodeId);
        const anchor = [c.afterId, ...(c.precedingIds ?? [])].find((x) => x && parent.children.includes(x));
        const at = anchor ? parent.children.indexOf(anchor) : -1;
        parent.children.splice(at + 1, 0, c.nodeId);
        break;
      }
    }
  }
  return unflatten(m);
}
