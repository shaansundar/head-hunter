import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import {
  closeDb,
  enqueue,
  eq,
  getDb,
  getPool,
  jobPostings,
  jobSightings,
  matches,
  sources,
  stopBoss,
  tracks,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { pollBatches, setAnthropicFactory, setClaudeCodeQuery, setLlmProviderOverride } from "@hh/llm";
import { FakeClaudeCode } from "@hh/llm/testing/fake-claude-code";
import { MockAnthropic, refusal, text } from "@hh/llm/testing/mock-anthropic";
import { type FetchLike, ingestRaw, type RawPosting, runSource, syncSources } from "@hh/sources";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyScore,
  type MatchScore,
  queueScoringGroups,
  releaseStuckScoring,
  scoreGroup,
  scoreNow,
  scorerAgreement,
  setVerdict,
  submitScoringBatch,
} from "./scorer";

const FIX = path.join(repoRoot(), "fixtures", "postings");
const ghFixture = JSON.parse(fs.readFileSync(path.join(FIX, "greenhouse.json"), "utf8"));

function ghFetch(jobs: unknown[]): FetchLike {
  return async (url) =>
    url.includes("greenhouse") ? new Response(JSON.stringify({ jobs, meta: {} })) : new Response("", { status: 404 });
}

function score(
  over: Partial<MatchScore["subscores"]> = {},
  eligibility: MatchScore["eligibility"] = "eligible",
): MatchScore {
  return {
    eligibility,
    eligibilityReason: "Bengaluru hybrid",
    score: 0,
    subscores: {
      trackAlignment: 22,
      skillsCoverage: 20,
      seniorityFit: 12,
      domainRelevance: 8,
      locationFit: 10,
      compFit: 3,
      companySignal: 7,
      ...over,
    },
    mustHaveGaps: [],
    strengths: ["led the metrics layer [f_x]"],
    redFlags: [],
    pivotAngle: "Lead with the metrics layer",
    keywords: ["dbt"],
    confidence: 0.8,
  };
}

async function activeTrack(titles: string[]) {
  const [t] = await getDb()
    .insert(tracks)
    .values({
      title: "Applied AI",
      family: "AI",
      seniority: "IC4",
      status: "active",
      hypothesis: { resumeAngle: "AI" },
      search: { titles, keywords: [], exclude: ["intern"], seniorityTerms: [] },
    })
    .returning();
  return t!;
}

describe("phase 5: discovery and scoring", () => {
  let mock: MockAnthropic;
  beforeEach(async () => {
    await resetTestDb();
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(async () => {
    await stopBoss();
    await closeDb();
  });

  it("merges sightings of the same role from an ATS and a board into one posting, preferring the ATS", async () => {
    const board: RawPosting = {
      externalId: "rok-1",
      url: "https://remoteok.com/x",
      title: "Sr. Data Engineer",
      company: "Acme Inc",
      locations: ["Bangalore, India"],
      descriptionText: "short",
      raw: {},
    };
    const ats: RawPosting = {
      ...board,
      externalId: "gh-9",
      url: "https://boards.greenhouse.io/acme/jobs/9",
      title: "Senior Data Engineer",
      company: "ACME",
      descriptionHtml: "<p>Full description from the ATS.</p>",
      applyUrl: "https://boards.greenhouse.io/acme/jobs/9",
      atsType: "greenhouse",
      atsJobId: "9",
    };
    const a = await ingestRaw(board, { id: "src-board", type: "remoteok" });
    const b = await ingestRaw(ats, { id: "src-gh", type: "greenhouse" });
    const again = await ingestRaw(board, { id: "src-board", type: "remoteok" });
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ postingId: a.postingId, merged: true });
    expect(again.postingId).toBe(a.postingId);
    const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, a.postingId));
    expect(p).toMatchObject({ atsType: "greenhouse", applyUrl: "https://boards.greenhouse.io/acme/jobs/9" });
    expect(p!.descriptionMd).toContain("Full description");
    expect(await getDb().select().from(jobSightings).where(eq(jobSightings.postingId, a.postingId))).toHaveLength(2);
  });

  it("sweeps a source, filters by location policy, creates matches for active tracks, and closes missing postings", async () => {
    const track = await activeTrack(["Applied AI Engineer", "AI Engineer"]);
    const [src] = await getDb()
      .insert(sources)
      .values({ type: "greenhouse", key: "gitlab", config: { companyName: "GitLab" } })
      .returning();
    const jobs = ghFixture.jobs as { title: string; location: { name: string } }[];
    const r1 = await runSource(src!.id, { fetch: ghFetch(jobs) });
    expect(r1.error).toBeUndefined();
    expect(r1.created).toBe(jobs.length);
    const posts = await getDb().select().from(jobPostings);
    const blr = posts.find((p) => p.title === "Applied AI Engineer, Enterprise AI")!;
    expect(blr.locations[0]!.city).toBe("Bengaluru");
    const ms = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
    expect(ms.map((m) => m.postingId)).toContain(blr.id);
    expect(ms.every((m) => m.status === "pending")).toBe(true);
    const [s1] = await getDb().select().from(sources).where(eq(sources.id, src!.id));
    expect(s1!.health).toMatchObject({ status: "ok", lastCount: jobs.length });

    // Second sweep without the first job: it gets closed.
    const later = new Date(Date.now() + 60_000);
    await runSource(src!.id, { fetch: ghFetch(jobs.slice(1)), now: later });
    const [closed] = await getDb().select().from(jobPostings).where(eq(jobPostings.title, jobs[0]!.title));
    expect(closed!.status).toBe("closed");
  });

  it("auto-pauses a source after 5 consecutive failures", async () => {
    const [src] = await getDb().insert(sources).values({ type: "greenhouse", key: "broken" }).returning();
    const failing: FetchLike = async () => new Response("down", { status: 500 });
    for (let i = 0; i < 5; i++) await runSource(src!.id, { fetch: failing });
    const [s] = await getDb().select().from(sources).where(eq(sources.id, src!.id));
    expect(s).toMatchObject({ enabled: false });
    expect(s!.health).toMatchObject({ status: "paused", consecutiveFailures: 5 });
  });

  it("on Claude Code, scores pending matches in groups (one call per group) and re-queues missing ones", async () => {
    const fake = new FakeClaudeCode();
    setClaudeCodeQuery(fake.query);
    setLlmProviderOverride("claude_code");
    try {
      const track = await activeTrack(["Applied AI Engineer", "AI Engineer"]);
      const [src] = await getDb()
        .insert(sources)
        .values({ type: "greenhouse", key: "gitlab", config: { companyName: "GitLab" } })
        .returning();
      const base = ghFixture.jobs[0];
      const roles = ["Platform", "Search", "Agents", "Evaluation", "Retrieval"];
      const jobs = roles.map((r, i) => ({
        ...base,
        id: 990_000 + i,
        title: `Applied AI Engineer, ${r}`,
        absolute_url: `${base.absolute_url}?r=${i}`,
      }));
      await runSource(src!.id, { fetch: ghFetch(jobs) });
      const pending = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
      expect(pending.length).toBe(5);

      const groups = await queueScoringGroups(500, 2);
      expect(groups.flat().sort()).toEqual(pending.map((m) => m.id).sort());
      expect(groups.every((g) => g.length <= 2)).toBe(true);
      const queued = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
      expect(queued.every((m) => m.status === "queued")).toBe(true);

      // Each call returns scores by posting id; the first call leaves one posting out.
      let first = true;
      for (const _g of groups) {
        fake.route("# A5 Eligibility", (req) => {
          const ids = [...req.userText.matchAll(/<posting id="(m_[^"]+)">/g)].map((x) => x[1]!);
          expect(req.userText).toContain("Return exactly one entry in `results` per posting");
          const keep = first ? ids.slice(1) : ids;
          first = false;
          return { structured: { results: keep.map((id) => ({ id, score: score() })) } };
        });
      }
      for (const g of groups) await scoreGroup(g);
      expect(fake.calls).toHaveLength(groups.length);
      expect(fake.calls[0]!.options.model).toBe("claude-sonnet-5-5"); // bulk scoring runs on Sonnet
      const after = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
      expect(after.filter((m) => m.status === "scored")).toHaveLength(pending.length - 1);
      expect(after.filter((m) => m.status === "scored").every((m) => m.tier === "A" && m.score === 82)).toBe(true);
      expect(after.filter((m) => m.status === "pending")).toHaveLength(1);

      // The hourly job dispatches by provider, and skips matches another run already queued.
      expect((await submitScoringBatch()).provider).toBe("claude_code");
    } finally {
      setClaudeCodeQuery(undefined);
      setLlmProviderOverride(undefined);
    }
  });

  it("hourly runs don't re-queue queued matches; matches stuck queued with nothing scoring go back to pending", async () => {
    setLlmProviderOverride("claude_code");
    try {
      const track = await activeTrack(["Applied AI Engineer"]);
      const [src] = await getDb()
        .insert(sources)
        .values({ type: "greenhouse", key: "gitlab", config: { companyName: "GitLab" } })
        .returning();
      const base = ghFixture.jobs[0];
      const jobs = ["Platform", "Search", "Agents"].map((r, i) => ({
        ...base,
        id: 991_000 + i,
        title: `Applied AI Engineer, ${r}`,
        absolute_url: `${base.absolute_url}?s=${i}`,
      }));
      await runSource(src!.id, { fetch: ghFetch(jobs) });
      const first = await submitScoringBatch();
      expect(first.matches).toBe(3);
      // The next hour's run finds nothing new while the group is still queued (e.g. deferred to a usage reset).
      const second = await submitScoringBatch();
      expect(second).toMatchObject({ groups: 0, matches: 0, released: 0 });

      // The worker died past the job's retries: the job is gone, the matches still say queued.
      await getPool().query("delete from pgboss.job where name = 'scoring.group'");
      await getPool().query("update matches set updated_at = now() - interval '3 hours' where track_id = $1", [
        track.id,
      ]);
      // A queued group elsewhere means scoring is still under way: nothing is released.
      await enqueue("scoring.group", { matchIds: ["other"] });
      expect(await releaseStuckScoring()).toBe(0);
      await getPool().query("delete from pgboss.job where name = 'scoring.group'");
      // Recently queued matches are left alone.
      expect(await releaseStuckScoring(new Date(), 4 * 3600_000)).toBe(0);

      const third = await submitScoringBatch();
      expect(third).toMatchObject({ released: 3, groups: 1, matches: 3 });
      const after = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
      expect(after.every((m) => m.status === "queued")).toBe(true);
    } finally {
      setLlmProviderOverride(undefined);
    }
  });

  it("scores pending matches with a Message Batch keyed by custom_id and tiers them", async () => {
    const track = await activeTrack(["Applied AI Engineer", "AI Engineer"]);
    const [src] = await getDb()
      .insert(sources)
      .values({ type: "greenhouse", key: "gitlab", config: { companyName: "GitLab" } })
      .returning();
    await runSource(src!.id, { fetch: ghFetch(ghFixture.jobs) });
    const pending = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
    expect(pending.length).toBeGreaterThan(0);
    // Odd matches score high, even ones low; one batch result is a refusal.
    mock.batchReply = (customId) => {
      const idx = pending.findIndex((m) => `m_${m.id}` === customId);
      if (idx === 0 && pending.length > 2) return refusal();
      return text(JSON.stringify(idx % 2 ? score() : score({ trackAlignment: 5, skillsCoverage: 5 })));
    };
    const { batch, provider } = await submitScoringBatch();
    expect(provider).toBe("api");
    expect(batch!.requestCount).toBe(pending.length);
    const req = mock.batches.values().next().value!.requests[0]!;
    expect(req.custom_id).toMatch(/^m_[0-9A-Z]{26}$/);
    expect((req.params as any).output_config.format.type).toBe("json_schema");
    expect((req.params as any).fallbacks).toBeUndefined();
    expect((req.params as any).messages[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    mock.endAllBatches();
    await pollBatches();
    const scored = await getDb().select().from(matches).where(eq(matches.trackId, track.id));
    const high = scored.filter((m, _i) => m.status === "scored" && pending.findIndex((p) => p.id === m.id) % 2 === 1);
    expect(high.every((m) => m.tier === "A" && m.score === 82)).toBe(true);
    expect(scored.filter((m) => m.status === "scored" && m.tier === "C").length).toBeGreaterThan(0);
    if (pending.length > 2) {
      // The refused one stays queued and is re-scored synchronously (job.score.now).
      const refusedId = pending[0]!.id;
      expect(scored.find((m) => m.id === refusedId)!.status).toBe("queued");
      mock.push(text(JSON.stringify(score())));
      const res = await scoreNow(refusedId);
      expect(res.status).toBe("succeeded");
      const body = mock.messageRequests.at(-1)!.body as any;
      expect(body.fallbacks).toBe("default");
      expect(body.output_config.effort).toBe("low");
    }
  });

  it("an ineligible match is tier C; verdicts feed exemplars and the agreement metric", async () => {
    const track = await activeTrack(["Data Engineer"]);
    const p1 = await ingestRaw(
      { externalId: "1", url: "u1", title: "Data Engineer", company: "A", locations: ["Bangalore"], raw: {} },
      { id: "s", type: "x" },
    );
    const p2 = await ingestRaw(
      { externalId: "2", url: "u2", title: "Data Engineer II", company: "B", locations: ["Bengaluru"], raw: {} },
      { id: "s", type: "x" },
    );
    const [m1] = await getDb().insert(matches).values({ postingId: p1.postingId, trackId: track.id }).returning();
    const [m2] = await getDb().insert(matches).values({ postingId: p2.postingId, trackId: track.id }).returning();
    await applyScore(m1!.id, score(), null);
    await applyScore(m2!.id, score({}, "ineligible"), null);
    const [a, b] = [
      (await getDb().select().from(matches).where(eq(matches.id, m1!.id)))[0]!,
      (await getDb().select().from(matches).where(eq(matches.id, m2!.id)))[0]!,
    ];
    expect(a.tier).toBe("A");
    expect(b.tier).toBe("C");
    const [post] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, p1.postingId));
    expect(post!.status).toBe("shortlisted");
    await setVerdict(m1!.id, "approve", null);
    await setVerdict(m2!.id, "approve", "location");
    expect(await scorerAgreement(track.id)).toMatchObject({ labelled: 2, agree: 1, agreement: 0.5 });
    // The next scoring request carries the verdicts as exemplars after the cache breakpoint.
    mock.push(text(JSON.stringify(score())));
    await scoreNow(m1!.id);
    const content = (mock.messageRequests.at(-1)!.body as any).messages[0].content;
    expect(content[1].text).toContain("recent verdicts");
    expect(content[1].cache_control).toBeUndefined();
  });
  it("a retired track stops searching and scoring; its matches don't hold a posting back", async () => {
    const keep = await activeTrack(["Data Engineer"]);
    const old = await activeTrack(["Data Engineer II"]);
    const liSources = async () =>
      Object.fromEntries(
        (await getDb().select().from(sources).where(eq(sources.type, "linkedin_guest"))).map((x) => [x.key, x.enabled]),
      );
    const paused = { status: "paused", consecutiveFailures: 5, lastError: "429", lastSuccessAt: null, lastCount: 0 };
    await syncSources();
    expect(await liSources()).toEqual({ [keep.id]: true, [old.id]: true });
    // Retired: its search turns off.
    await getDb().update(tracks).set({ status: "retired" }).where(eq(tracks.id, old.id));
    await syncSources();
    expect(await liSources()).toEqual({ [keep.id]: true, [old.id]: false });
    // Resumed: back on.
    await getDb().update(tracks).set({ status: "active" }).where(eq(tracks.id, old.id));
    await syncSources();
    expect(await liSources()).toEqual({ [keep.id]: true, [old.id]: true });
    // A source that paused itself after repeated failures stays off, even for an active track.
    await getDb().update(sources).set({ health: paused }).where(eq(sources.key, keep.id));
    await syncSources();
    expect(await liSources()).toEqual({ [keep.id]: false, [old.id]: true });
    await getDb()
      .update(sources)
      .set({ health: { ...paused, status: "ok", consecutiveFailures: 0 }, enabled: true })
      .where(eq(sources.key, keep.id));
    await getDb().update(tracks).set({ status: "retired" }).where(eq(tracks.id, old.id));
    await syncSources();

    const p = await ingestRaw(
      { externalId: "1", url: "u1", title: "Data Engineer", company: "A", locations: ["Bangalore"], raw: {} },
      { id: "s", type: "x" },
    );
    const [mKeep] = await getDb().insert(matches).values({ postingId: p.postingId, trackId: keep.id }).returning();
    const [mOld] = await getDb().insert(matches).values({ postingId: p.postingId, trackId: old.id }).returning();
    const groups = await queueScoringGroups();
    expect(groups.flat()).toEqual([mKeep!.id]);
    expect((await getDb().select().from(matches).where(eq(matches.id, mOld!.id)))[0]!.status).toBe("pending");
    await applyScore(mKeep!.id, score(), null);
    const [post] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, p.postingId));
    expect(post!.status).toBe("shortlisted");
  });
});
