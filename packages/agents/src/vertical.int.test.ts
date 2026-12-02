import type { RoleHypothesis, VerticalPlan } from "@hh/core";
import {
  answerVerticalQuestion,
  closeDb,
  confirmVertical,
  conversations,
  createFact,
  editVerticalResult,
  eq,
  filterResults,
  getDb,
  getPool,
  getVertical,
  jobPostings,
  matches,
  reopenVerticalQuestion,
  resumeDocuments,
  startVertical,
  stopBoss,
  timelineEvents,
  tracks,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, toolUse } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { draftVertical, finishVertical, planVertical } from "./vertical";

const A15 = "# A15 Vertical Planner";
const W = { options: null, unit: null, currency: null, placeholder: null };

function hyp(title: string, refs: string[], extra: Partial<RoleHypothesis> = {}): RoleHypothesis {
  return {
    title,
    family: "Solutions",
    seniority: "IC4",
    pivotDistance: "adjacent",
    whyFit: `Ran the partner integrations [${refs[0]}].`,
    transferableEvidence: refs,
    gaps: [{ skill: "Demos", severity: "minor", mitigation: "Record a product demo" }],
    marketSignal: { postings30d: 1, regions: [{ region: "Europe", count: 1 }], sampleTitles: [title] },
    search: {
      titles: [title.split(" – ")[0]!, "Sales Engineer"],
      keywords: ["pre-sales"],
      exclude: ["onsite", "intern"],
      seniorityTerms: [],
    },
    compBand: { currency: "EUR", min: 60000, max: 85000, basis: "remote EU, 2026" },
    resumeAngle: "Lead with the integrations work.",
    ...extra,
  };
}

const plan = (p: Partial<VerticalPlan>): VerticalPlan => ({
  understood: "Solutions Engineer at developer-tools companies, remote from Europe",
  overlap: null,
  fit: { level: "partial", summary: "Integrations work transfers.", gaps: [] },
  market: "Steady demand in Europe.",
  questions: [],
  notes: [],
  ...p,
});

async function jobs(name: string, conversationId: string) {
  const { rows } = await getPool().query<{ n: number }>(
    "select count(*)::int as n from pgboss.job where name = $1 and data->>'conversationId' = $2",
    [name, conversationId],
  );
  return rows[0]!.n;
}

const value = (v: unknown) => ({ kind: "value" as const, value: v });

describe("a new vertical on request (ADR 010)", () => {
  let mock: MockAnthropic;
  let ach: { ref: string };
  let fde: typeof tracks.$inferSelect | undefined;

  beforeEach(async () => {
    await resetTestDb();
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    const exp = await createFact({
      kind: "experience",
      body: { title: "Senior Data Engineer", org: "Northwind", start: "2021-03" },
      source: "resume",
      verified: true,
    });
    ach = await createFact({
      kind: "achievement",
      body: { text: "Ran the partner integrations programme", experienceRef: exp.ref },
      source: "resume",
      verified: true,
    });
    await createFact({ kind: "logistics", body: { key: "full_name", value: "Priya Raman" }, source: "resume" });
    [fde] = await getDb()
      .insert(tracks)
      .values({
        title: "Forward Deployed Engineer",
        family: "Engineering",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: {
          titles: ["Forward Deployed Engineer"],
          keywords: ["agents"],
          exclude: ["intern"],
          seniorityTerms: [],
        },
      })
      .returning();
    // A posting found earlier that no track wanted: it passed the global filters.
    const [p] = await getDb()
      .insert(jobPostings)
      .values({
        companyName: "Acme Dev Tools",
        title: "Solutions Engineer",
        titleNorm: "solutions engineer",
        fingerprint: "se-1",
        workplace: "remote",
        eligibility: "eligible",
        status: "filtered_out",
      })
      .returning();
    await getDb()
      .insert(filterResults)
      .values({ postingId: p!.id, trackId: "", passed: true, reasons: [], eligibility: "eligible", details: {} });
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(async () => {
    await stopBoss();
    await closeDb();
  });

  it("thinks, asks (overlap first, then fit), follows up once, drafts, and starts hunting on confirm", async () => {
    const v = await startVertical("  Solutions engineer at developer-tools startups  ");
    expect(v.state.phase).toBe("thinking");
    expect(v.state.request).toBe("Solutions engineer at developer-tools startups");
    expect(await jobs("vertical.plan", v.id)).toBe(1);

    mock.route(
      A15,
      toolUse("market_stats", { titles: ["Solutions Engineer"], keywords: ["pre-sales"] }),
      submit(
        plan({
          overlap: { trackId: fde!.id, reason: "Both are customer-facing engineering roles" },
          fit: {
            level: "weak",
            summary: `Integrations work transfers [${ach.ref}] [f_zz9999].`,
            gaps: [{ skill: "Quota", severity: "major", mitigation: "Frame partner revenue" }],
          },
          questions: [
            {
              id: "flavour",
              question: "Pre-sales or post-sales?",
              why: null,
              widget: {
                ...W,
                type: "single_select",
                options: [
                  { value: "pre", label: "Pre-sales" },
                  { value: "post", label: "Post-sales" },
                ],
              },
            },
            { id: "stage", question: "What kind of company?", why: null, widget: { ...W, type: "short_text" } },
          ],
        }),
      ),
    );
    expect(await planVertical(v.id)).toMatchObject({ questions: 4, overlap: "Forward Deployed Engineer", fit: "weak" });
    let s = (await getVertical(v.id))!.state;
    expect(s.phase).toBe("asking");
    expect(s.questions.map((q) => q.id)).toEqual(["overlap", "fit", "flavour", "stage"]);
    expect(s.findings!.fit.summary).toBe(`Integrations work transfers [${ach.ref}].`);
    const req = mock.requestsFor(A15)[0]!.body as any;
    expect(req.tools.map((t: any) => t.name)).toEqual(["market_stats", "web_search", "web_fetch", "submit_result"]);
    expect(req.output_config.effort).toBe("medium");
    const task = JSON.stringify(req.messages[0].content);
    expect(task).toContain("<mode>plan</mode>");
    expect(task).toContain("Solutions engineer at developer-tools startups");
    expect(task).toContain(fde!.id);
    // Running the plan again does nothing (a retried job).
    expect(await planVertical(v.id)).toMatchObject({ skipped: "phase asking" });

    await answerVerticalQuestion(v.id, "overlap", value("separate"));
    await answerVerticalQuestion(v.id, "fit", value("continue"));
    await answerVerticalQuestion(v.id, "flavour", value("pre"));
    expect(await jobs("vertical.draft", v.id)).toBe(0);
    s = (await answerVerticalQuestion(v.id, "stage", { kind: "explain", text: "Seed to Series B, devtools" }))!;
    expect(s.phase).toBe("drafting");
    expect(await jobs("vertical.draft", v.id)).toBe(1);

    // First draft: one follow-up.
    mock.route(
      A15,
      submit({
        followUps: [
          {
            id: "floor",
            question: "What's your pay floor for this role?",
            why: null,
            widget: { ...W, type: "money_range", currency: "EUR" },
          },
        ],
        track: null,
        widen: null,
        summary: "",
      }),
    );
    expect(await draftVertical(v.id)).toEqual({ followUps: 1 });
    s = (await getVertical(v.id))!.state;
    expect(s.phase).toBe("asking");
    expect(s.followUpsAsked).toBe(true);
    expect(s.questions.at(-1)).toMatchObject({ id: "more-floor", kind: "followup", status: "open" });
    let draftTask = JSON.stringify((mock.requestsFor(A15).at(-1)!.body as any).messages[0].content);
    expect(draftTask).toContain("Follow-ups are allowed");
    expect(draftTask).toContain("Answer: Pre-sales");
    expect(draftTask).toContain("Answer: Seed to Series B, devtools");
    expect(draftTask).toContain("Draft a new track");

    await answerVerticalQuestion(v.id, "more-floor", value({ min: 70000, max: null, currency: "EUR" }));
    // Second draft: follow-ups aren't allowed any more (ignored if sent), the track comes back.
    mock.route(
      A15,
      submit({
        followUps: [{ id: "again", question: "One more?", why: null, widget: { ...W, type: "short_text" } }],
        track: hyp("Solutions Engineer – Developer Tools", [ach.ref, "f_unknown"]),
        widen: null,
        summary: "Pre-sales solutions engineering at devtools startups.",
      }),
    );
    expect(await draftVertical(v.id)).toEqual({ track: "Solutions Engineer – Developer Tools" });
    draftTask = JSON.stringify((mock.requestsFor(A15).at(-1)!.body as any).messages[0].content);
    expect(draftTask).toContain("Follow-ups are not allowed now");
    expect(draftTask).toContain("EUR 70,000 or more a year");
    s = (await getVertical(v.id))!.state;
    expect(s.phase).toBe("review");
    expect(s.result).toMatchObject({ kind: "create", trackId: null });
    if (s.result?.kind !== "create") throw new Error("expected a track");
    expect(s.result.hypothesis.search.exclude).toEqual(["intern"]); // place words dropped
    expect(s.result.hypothesis.transferableEvidence).toEqual([ach.ref]);
    expect(s.result.hypothesis.unknownRefs).toEqual(["f_unknown"]);

    // Change an answer: back to asking, the result is dropped until the draft is redone.
    await reopenVerticalQuestion(v.id, "flavour");
    expect((await getVertical(v.id))!.state).toMatchObject({ phase: "asking", result: null });
    await answerVerticalQuestion(v.id, "flavour", value("pre"));
    mock.route(
      A15,
      submit({
        followUps: [],
        track: hyp("Solutions Engineer – Developer Tools", [ach.ref]),
        widen: null,
        summary: "Pre-sales solutions engineering at devtools startups.",
      }),
    );
    await draftVertical(v.id);

    await editVerticalResult(v.id, { title: "Solutions Engineer", search: { exclude: ["intern", "hybrid", "sdr"] } });
    await confirmVertical(v.id);
    expect((await getVertical(v.id))!.state.phase).toBe("saving");
    expect(await jobs("vertical.finish", v.id)).toBe(1);

    const out = await finishVertical(v.id);
    expect(out).toMatchObject({ action: "created", matched: 1 });
    const [t] = await getDb().select().from(tracks).where(eq(tracks.title, "Solutions Engineer"));
    expect(t).toMatchObject({ status: "active", seniority: "IC4" });
    expect(t!.search.exclude).toEqual(["intern", "sdr"]);
    expect(t!.hypothesis).toMatchObject({ origin: "owner", conversationId: v.id });
    const [doc] = await getDb().select().from(resumeDocuments).where(eq(resumeDocuments.id, t!.resumeDocumentId!));
    expect(doc).toMatchObject({ kind: "track", trackId: t!.id });
    // The posting found earlier now matches it, waiting to be scored; searches and scoring are queued.
    const m = await getDb().select().from(matches).where(eq(matches.trackId, t!.id));
    expect(m).toHaveLength(1);
    expect(m[0]!.status).toBe("pending");
    const [p] = await getDb().select().from(jobPostings);
    expect(p!.status).toBe("eligible");
    const { rows } = await getPool().query<{ name: string }>(
      "select name from pgboss.job where name in ('sources.schedule', 'scoring.batch.submit') order by name",
    );
    expect(rows.map((r) => r.name)).toEqual(["scoring.batch.submit", "sources.schedule"]);
    const done = await getVertical(v.id);
    expect(done).toMatchObject({ status: "done" });
    expect(done!.state.outcome).toEqual({
      trackId: t!.id,
      title: "Solutions Engineer",
      action: "created",
      matched: 1,
      trackStatus: "active",
    });
    // A retried finish changes nothing.
    expect(await finishVertical(v.id)).toMatchObject({ already: { trackId: t!.id } });
    expect(await getDb().select().from(tracks)).toHaveLength(2);
  });

  it("widens the overlapping track instead when the owner says so", async () => {
    const v = await startVertical("Applied AI solutions roles");
    mock.route(
      A15,
      submit(
        plan({
          overlap: { trackId: fde!.id, reason: "Same customer-facing engineering" },
          fit: { level: "strong", summary: "Done it.", gaps: [] },
        }),
      ),
      submit({
        followUps: [],
        track: null,
        widen: {
          titles: ["Solutions Engineer", "forward deployed engineer"],
          keywords: ["pre-sales", "Agents"],
          exclude: ["hybrid"],
          seniorityTerms: [],
        },
        summary: "Adds solutions titles.",
      }),
    );
    await planVertical(v.id);
    expect((await getVertical(v.id))!.state.questions.map((q) => q.id)).toEqual(["overlap"]);
    await answerVerticalQuestion(v.id, "overlap", value("widen"));
    await draftVertical(v.id);
    const draftTask = JSON.stringify((mock.requestsFor(A15).at(-1)!.body as any).messages[0].content);
    expect(draftTask).toContain('Widen the existing track \\"Forward Deployed Engineer\\"');
    const s = (await getVertical(v.id))!.state;
    expect(s.result).toMatchObject({
      kind: "widen",
      trackId: fde!.id,
      added: { titles: ["Solutions Engineer"], keywords: ["pre-sales"], exclude: [], seniorityTerms: [] },
    });
    await confirmVertical(v.id);
    expect(await finishVertical(v.id)).toMatchObject({ trackId: fde!.id, action: "widened", matched: 1 });
    const all = await getDb().select().from(tracks);
    expect(all).toHaveLength(1);
    expect(all[0]!.search).toEqual({
      titles: ["Solutions Engineer", "Forward Deployed Engineer"],
      keywords: ["agents", "pre-sales"],
      exclude: ["intern"],
      seniorityTerms: [],
    });
    const ev = await getDb().select().from(timelineEvents).where(eq(timelineEvents.type, "search_tuned"));
    expect(ev).toHaveLength(1);
  });

  it("stops on a no to a weak fit, without drafting", async () => {
    const v = await startVertical("Brain surgeon");
    mock.route(A15, submit(plan({ fit: { level: "weak", summary: "No medical background.", gaps: [] } })));
    await planVertical(v.id);
    const s = await answerVerticalQuestion(v.id, "fit", value("stop"));
    expect(s.phase).toBe("stopped");
    expect(await jobs("vertical.draft", v.id)).toBe(0);
    const [row] = await getDb().select().from(conversations).where(eq(conversations.id, v.id));
    expect(row!.status).toBe("stopped");
  });

  it("asks about an overlap the draft reveals before creating a duplicate", async () => {
    const v = await startVertical("FDE roles at AI startups");
    mock.route(
      A15,
      submit(
        plan({ questions: [{ id: "stage", question: "Stage?", why: null, widget: { ...W, type: "short_text" } }] }),
      ),
      submit({
        followUps: [],
        track: hyp("Senior Forward Deployed Engineer", [ach.ref]),
        widen: null,
        summary: "FDE.",
      }),
      submit({
        followUps: [],
        track: hyp("Senior Forward Deployed Engineer", [ach.ref]),
        widen: null,
        summary: "FDE.",
      }),
    );
    await planVertical(v.id);
    await answerVerticalQuestion(v.id, "stage", value("Seed"));
    expect(await draftVertical(v.id)).toEqual({ overlapAsked: "Forward Deployed Engineer" });
    let s = (await getVertical(v.id))!.state;
    expect(s.phase).toBe("asking");
    expect(s.questions.map((q) => q.id)).toEqual(["overlap", "stage"]);
    expect(s.findings!.overlap).toMatchObject({ trackId: fde!.id });
    // The owner wants it separate anyway: the next draft is accepted.
    s = await answerVerticalQuestion(v.id, "overlap", value("separate"));
    expect(s.phase).toBe("drafting");
    expect(await draftVertical(v.id)).toEqual({ track: "Senior Forward Deployed Engineer" });
  });

  it("drafts at once when there is nothing to ask", async () => {
    const v = await startVertical("Developer advocate for databases");
    mock.route(A15, submit(plan({ fit: { level: "strong", summary: "Yes.", gaps: [] } })));
    expect(await planVertical(v.id)).toMatchObject({ questions: 0 });
    expect((await getVertical(v.id))!.state.phase).toBe("drafting");
    expect(await jobs("vertical.draft", v.id)).toBe(1);
  });
});
