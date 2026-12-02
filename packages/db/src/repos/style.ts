import { enqueue } from "../queue";
import { getSetting, setSetting } from "../settings-repo";

export type StyleKind = "resume" | "letter" | "outreach" | "answers";

/** How many new edits of a kind trigger a re-summary (`style.summarize`). */
export const STYLE_BATCH = 3;
const MAX_PENDING = 40;

/**
 * Records a user edit to an agent draft (job fork, letter, outreach message, answer). Identical text is ignored; once
 * STYLE_BATCH edits of a kind accumulate, the worker summarizes them into style notes (SPEC §7.5).
 */
export async function recordStyleEdit(kind: StyleKind, before: string, after: string): Promise<boolean> {
  const a = before.trim();
  const b = after.trim();
  if (!a || !b || a === b) return false;
  const edits = await getSetting("style_edits");
  const next = [
    ...edits,
    { kind, before: a.slice(0, 4000), after: b.slice(0, 4000), at: new Date().toISOString() },
  ].slice(-MAX_PENDING);
  await setSetting("style_edits", next);
  if (next.filter((e) => e.kind === kind).length >= STYLE_BATCH) {
    await enqueue("style.summarize", { kind }, { singletonKey: `style:${kind}` });
  }
  return true;
}
