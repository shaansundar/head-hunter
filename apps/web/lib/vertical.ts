import { describeAgentSteps, type VerticalState } from "@hh/core";
import { getPool, getSetting, type Vertical } from "@hh/db";

/** What the new-vertical screens need (ADR 010): the state, what the planner is doing now, and any Claude pause. */
export interface VerticalView {
  id: string;
  status: string;
  state: VerticalState;
  /** While thinking or drafting: the planner's web searches, pages and job counts so far, oldest first. */
  activity: string[];
  llmPausedUntil: string | null;
}

/** The planner's latest run for this vertical since the step started, as activity lines. */
async function activity(id: string, since: string | null): Promise<string[]> {
  const { rows } = await getPool().query<{ type: string; name: string | null; data: unknown }>(
    `select s.type, s.name, s.data from agent_steps s
      where s.run_id = (select r.id from agent_runs r
                         where r.agent = 'vertical_planner' and r.entity_ref->>'id' = $1 and r.started_at >= $2
                         order by r.started_at desc limit 1)
      order by s.seq`,
    [id, since ?? new Date(0).toISOString()],
  );
  return describeAgentSteps(rows).slice(-8);
}

export async function verticalView(v: Vertical | null): Promise<VerticalView | null> {
  if (!v) return null;
  const s = v.state;
  const step = s.phase === "thinking" ? s.plan : s.phase === "drafting" ? s.draft : null;
  const pause = await getSetting("llm_pause");
  return {
    id: v.id,
    status: v.status,
    state: s,
    activity: step ? await activity(v.id, step.startedAt) : [],
    llmPausedUntil: pause.until && new Date(pause.until) > new Date() ? pause.until : null,
  };
}
