import { runScout, scoreGroup, scoreNow, submitScoringBatch } from "@hh/agents";
import { isWithinWindow } from "@hh/core";
import { enqueue, eq, getDb, getPool, jobPostings, ne, tracks } from "@hh/db";
import { hasAnthropicCredentials, llmAvailable, pollBatches } from "@hh/llm";
import { closeStaleBoardPostings, dueSources, filterPostings, getConnector, runSource, syncSources } from "@hh/sources";
import { register } from "../registry";

/** Seconds between two LinkedIn guest searches: a burst of them gets HTTP 429 (ADR 008). */
export const LINKEDIN_GAP_SECONDS = 120;

/** Sources with a sweep already waiting or running (a delayed LinkedIn search may not have started yet). */
async function sweepsInFlight(): Promise<Set<string>> {
  const { rows } = await getPool().query<{ id: string }>(
    `select distinct data->>'sourceId' as id from pgboss.job
      where name in ('source.sweep', 'browser') and state in ('created', 'retry', 'active')
        and data->>'sourceId' is not null`,
  );
  return new Set(rows.map((r) => r.id));
}

/** Every 15 minutes: keep sources in sync with tracks and the watchlist, and queue the ones that are due. */
register("sources.schedule", async (_d, ctx) => {
  await syncSources();
  const now = new Date();
  const inFlight = await sweepsInFlight();
  let queued = 0;
  let linkedin = 0;
  for (const s of await dueSources(now)) {
    if (inFlight.has(s.id)) continue;
    // LinkedIn guest search runs at human pace, in working hours only, one search every couple of minutes.
    if (s.type === "linkedin_guest" && !isWithinWindow(now, { startHour: 9, endHour: 21 })) continue;
    // Logged-in job sites render in the owner's Chrome on the browser queue.
    if (getConnector(s.type).browser)
      await enqueue("browser", { task: "discover", sourceId: s.id }, { singletonKey: `discover:${s.id}` });
    else
      await enqueue(
        "source.sweep",
        { sourceId: s.id },
        {
          singletonKey: `sweep:${s.id}`,
          ...(s.type === "linkedin_guest" ? { startAfter: linkedin++ * LINKEDIN_GAP_SECONDS } : {}),
        },
      );
    queued++;
  }
  const closed = await closeStaleBoardPostings(now);
  ctx.log.info({ queued, closed }, "sources scheduled");
  return { queued, closed };
});

register<{ sourceId: string }>("source.sweep", async (data, ctx) => {
  const res = await runSource(data.sourceId);
  ctx.log.info(res, "source swept");
  // Urgent scoring for new pending matches happens in the nightly batch; nothing else to do here.
  return res;
});

/** Re-runs the hard filters (e.g. after the location policy or a track changed). */
register<{ postingIds?: string[]; all?: boolean }>("job.filter", async (data) => {
  const ids = data.all
    ? (await getDb().select({ id: jobPostings.id }).from(jobPostings).where(ne(jobPostings.status, "closed"))).map(
        (r) => r.id,
      )
    : (data.postingIds ?? []);
  return filterPostings(ids);
});

register("scoring.batch.submit", async (_d, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const r = await submitScoringBatch();
  ctx.log.info(
    {
      provider: r.provider,
      batch: r.batch?.anthropicBatchId ?? null,
      groups: r.groups,
      count: r.matches,
      released: r.released,
    },
    "scoring queued",
  );
  return {
    provider: r.provider,
    batchId: r.batch?.id ?? null,
    groups: r.groups,
    matches: r.matches,
    released: r.released,
  };
});

/** Message Batches exist only on the API provider; open batches are still collected if a key is present. */
register("scoring.batch.poll", async () => {
  if (!hasAnthropicCredentials()) return { skipped: "no Anthropic API key (batches are API-only)" };
  return pollBatches();
});

/** Claude Code provider: one call scores a group of ≤ 10 matches of one track. */
register<{ matchIds: string[] }>("scoring.group", async (data, ctx) => {
  const r = await scoreGroup(data.matchIds);
  ctx.log.info({ ...r, count: data.matchIds.length }, "scoring group");
  return r;
});

register<{ matchId: string }>("job.score.now", async (data) => {
  const res = await scoreNow(data.matchId);
  if (res.status === "failed" && res.retryable) throw new Error(res.error ?? "retryable");
  return { runId: res.runId, status: res.status };
});

register("scout.weekly", async (_d, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const active = await getDb().select().from(tracks).where(eq(tracks.status, "active"));
  for (const t of active) {
    const r = await runScout(t.id);
    ctx.log.info({ track: t.title, status: r.status, cost: r.costUsd }, "company scout");
  }
  return { tracks: active.length };
});
