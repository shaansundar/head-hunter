import { and, eq, gt, inArray } from "drizzle-orm";
import { getDb, getPool } from "../client";
import { enqueue } from "../queue";
import { agentRuns, tracks } from "../schema";

/** A Strategist run older than this that still says "running" was cut short (worker restart) and doesn't block. */
const STALE_MS = 30 * 60_000;

/**
 * When the Career Strategist is already working: a queued or running `agent.run` job for it, or a run in progress
 * (ADR 008). Null when it's free.
 */
export async function strategistBusy(now = new Date()): Promise<{ since: Date } | null> {
  const { rows } = await getPool().query<{ since: Date }>(
    `select min(created_on) as since from pgboss.job
      where name = 'agent.run' and data->>'agent' = 'strategist' and state in ('created', 'retry', 'active')`,
  );
  if (rows[0]?.since) return { since: new Date(rows[0].since) };
  const [run] = await getDb()
    .select({ since: agentRuns.startedAt })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.agent, "strategist"),
        eq(agentRuns.status, "running"),
        gt(agentRuns.startedAt, new Date(now.getTime() - STALE_MS)),
      ),
    )
    .limit(1);
  return run ? { since: run.since } : null;
}

export type ProposalRequest =
  | { queued: true; mode: "initial" | "weekly"; jobId: string | null }
  | { queued: false; busySince: Date };

/**
 * Asks the Strategist for track proposals, once at a time: refused while it's already working. With no tracks yet it
 * proposes an initial set; once tracks exist it reviews them (keep, tune, retire) and adds a track only when it's
 * clearly better than every existing one.
 */
export async function requestTrackProposals(): Promise<ProposalRequest> {
  const busy = await strategistBusy();
  if (busy) return { queued: false, busySince: busy.since };
  const existing = await getDb()
    .select({ id: tracks.id })
    .from(tracks)
    .where(inArray(tracks.status, ["proposed", "active", "paused"]))
    .limit(1);
  const mode = existing.length ? "weekly" : "initial";
  const jobId = await enqueue(
    "agent.run",
    { agent: "strategist", input: { mode } },
    { singletonKey: "strategist", singletonSeconds: 60 },
  );
  return { queued: true, mode, jobId };
}
