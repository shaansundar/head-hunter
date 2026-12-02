import { getSetting, type StyleKind, setSetting } from "@hh/db";
import { extract } from "@hh/llm";
import { z } from "zod";
import { prompt } from "./prompts";

export { recordStyleEdit, STYLE_BATCH, type StyleKind } from "@hh/db";
export const StyleNotes = z.object({ notes: z.array(z.string()) });

/** Summarizes pending edits of one kind into style notes (merged with the existing ones), then clears them. */
export async function summarizeStyle(kind: StyleKind) {
  const edits = (await getSetting("style_edits")).filter((e) => e.kind === kind);
  if (!edits.length) return { status: "skipped" as const, notes: null };
  const existing = (await getSetting("style_notes"))[kind] ?? [];
  const res = await extract({
    agent: "tailor",
    effort: "low",
    prompt: prompt("style_notes"),
    schema: StyleNotes,
    content: [
      `Kind: ${kind}`,
      `<existing_notes>\n${existing.map((n) => `- ${n}`).join("\n") || "(none)"}\n</existing_notes>`,
      ...edits.map(
        (e, i) => `<edit n="${i + 1}">\n<draft>\n${e.before}\n</draft>\n<edited>\n${e.after}\n</edited>\n</edit>`,
      ),
    ].join("\n\n"),
    input: { kind, edits: edits.length },
    maxTokens: 4000,
  });
  if (res.status !== "succeeded" || !res.output) return { status: res.status, notes: null };
  const notes = res.output.notes
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 10);
  await setSetting("style_notes", { ...(await getSetting("style_notes")), [kind]: notes });
  await setSetting(
    "style_edits",
    (await getSetting("style_edits")).filter((e) => e.kind !== kind || !edits.some((x) => x.at === e.at)),
  );
  return { status: res.status, notes };
}

/** The style-notes block injected into agent contexts. */
export async function styleContext(kinds: StyleKind[]): Promise<string> {
  const all = await getSetting("style_notes");
  const parts = kinds.filter((k) => all[k]?.length).map((k) => `### ${k}\n${all[k]!.map((n) => `- ${n}`).join("\n")}`);
  return parts.length ? `## Style notes (from the candidate's own edits)\n${parts.join("\n")}` : "";
}
