import { runSupervisor } from "@hh/agents";
import { llmAvailable } from "@hh/llm";
import { register } from "../registry";

/** 07:30 IST: plan, self-tune within the SPEC §6.7 limits, propose the rest, graduate or demote autopilot. */
register("supervisor.daily", async (_d, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const r = await runSupervisor();
  ctx.log.info(
    { status: r.status, applied: r.applied.length, graduations: r.graduations, demoted: r.demoted },
    "supervisor",
  );
  return { status: r.status, applied: r.applied, graduations: r.graduations, demoted: r.demoted };
});
