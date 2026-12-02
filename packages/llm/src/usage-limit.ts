import { fmtIST } from "@hh/core";
import { getSetting, notify, publish, setSetting } from "@hh/db";

/**
 * Claude subscription usage limits (ADR 005). When Claude Code reports that the plan's 5-hour or weekly limit is
 * used up, model work pauses until the reset time instead of failing: the run ends `rate_limited`, the pause is
 * recorded in `settings.llm_pause`, and the worker re-schedules the job for `retryAt`.
 */
export class UsageLimitError extends Error {
  override readonly name = "UsageLimitError";
  constructor(
    readonly retryAt: Date,
    readonly limit: string | null = null,
  ) {
    super(`Claude usage limit reached${limit ? ` (${limit})` : ""}; model work resumes at ${fmtIST(retryAt)} IST.`);
  }
}

/** True for a UsageLimitError, also across module copies (the worker and agents may load @hh/llm separately). */
export function isUsageLimitError(err: unknown): err is UsageLimitError {
  return err instanceof UsageLimitError || (err instanceof Error && err.name === "UsageLimitError");
}

/** The active pause, if any (an expired pause is ignored). */
export async function activeLlmPause(now = new Date()): Promise<{ until: Date; reason: string | null } | null> {
  const p = await getSetting("llm_pause");
  if (!p.until) return null;
  const until = new Date(p.until);
  return until > now ? { until, reason: p.reason } : null;
}

/** Throws UsageLimitError while a pause is active, so no Claude Code process is started for nothing. */
export async function assertLlmNotPaused(): Promise<void> {
  const p = await activeLlmPause();
  if (p) throw new UsageLimitError(p.until, p.reason);
}

/** Records a pause until `until` and tells the owner once per pause. Unknown reset times wait one hour. */
export async function pauseLlm(until: Date | null, reason: string | null): Promise<Date> {
  const resume = until && until.getTime() > Date.now() ? until : new Date(Date.now() + 60 * 60_000);
  const prev = await activeLlmPause();
  await setSetting("llm_pause", { until: resume.toISOString(), reason, since: new Date().toISOString() });
  await publish({ type: "llm.paused", until: resume.toISOString(), reason });
  if (!prev || prev.until.getTime() !== resume.getTime()) {
    await notify({
      kind: "alert",
      title: "Claude usage limit reached",
      body: `Model work (scoring, packages, triage, outreach drafts) is paused until ${fmtIST(resume)} IST${
        reason ? ` (${reason} limit)` : ""
      }. Queued jobs resume on their own; nothing is dropped.`,
      priority: "normal",
    });
  }
  return resume;
}

export async function clearLlmPause(): Promise<void> {
  await setSetting("llm_pause", { until: null, reason: null, since: null });
}
