import { z } from "zod";
import { extract } from "./extract";

/**
 * One tiny Haiku call through the real runtime (`hh llm:status --live`): proves the provider works end to end.
 * On Claude Code it uses a sliver of the plan's quota; on the API provider, a fraction of a cent.
 */
export async function llmLiveCheck() {
  const t0 = Date.now();
  const r = await extract({
    agent: "inbox_triage",
    prompt: { text: "Reply with the requested JSON.", version: "llm-check", path: "inline" },
    schema: z.object({ ok: z.boolean() }),
    content: 'Return {"ok": true}.',
    model: "claude-haiku-5-5",
    effort: "low",
  });
  return { ...r, ms: Date.now() - t0 };
}
