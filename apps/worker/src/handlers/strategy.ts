import { applyApproval, runStrategist } from "@hh/agents";
import { eq, getDb, strategistBusy, tracks } from "@hh/db";
import { llmAvailable } from "@hh/llm";
import { register } from "../registry";

register<{ approvalId: string }>("approval.apply", async (data, ctx) => {
  const res = await applyApproval(data.approvalId);
  ctx.log.info({ approvalId: data.approvalId, res }, "approval applied");
  return res;
});

/** Weekly strategy review (proposals only; every change goes through an approval). */
register("strategy.weekly", async (_data, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const active = await getDb().select({ id: tracks.id }).from(tracks).where(eq(tracks.status, "active"));
  if (active.length === 0) return { skipped: "no active tracks yet" };
  if (await strategistBusy()) return { skipped: "the Strategist is already working" };
  const res = await runStrategist({ mode: "weekly" });
  ctx.log.info(
    { status: res.status, created: res.created.length, skipped: res.skipped, cost: res.costUsd },
    "weekly strategy",
  );
  return { runId: res.runId, status: res.status };
});
