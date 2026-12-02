import type { RoleHypothesis } from "@hh/core";
import {
  agentRuns,
  approvals,
  closeDb,
  createFact,
  decideApproval,
  eq,
  getDb,
  getPool,
  jobPostings,
  requestTrackProposals,
  resumeDocuments,
  stopBoss,
  strategistBusy,
  tracks,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, toolUse } from "@hh/llm/testing/mock-anthropic";
import { headRevision } from "@hh/resume";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyApproval } from "./approvals";
import { marketStats, runStrategist } from "./strategist";

function hyp(title: string, refs: string[]): RoleHypothesis {
  return {
    title,
    family: "Data",
    seniority: "IC4",
    pivotDistance: "adjacent",
    whyFit: `Led the metrics layer [${refs[0]}].`,
    transferableEvidence: [...refs, "f_unknown"],
    gaps: [{ skill: "LookML", severity: "minor", mitigation: "Build a small LookML project" }],
    marketSignal: { postings30d: 3, regions: [{ region: "Europe", count: 3 }], sampleTitles: [title] },
    search: { titles: [title], keywords: ["dbt"], exclude: ["intern"], seniorityTerms: ["senior"] },
    compBand: { currency: "EUR", min: 60000, max: 85000, basis: "remote EU, 2026" },
    resumeAngle: "Lead with the metrics layer.",
  };
}

describe("phase 4: Career Strategist and tracks", () => {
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

  it("counts market postings from the system's own database", async () => {
    await getDb()
      .insert(jobPostings)
      .values([
        {
          companyName: "A",
          title: "Analytics Engineer",
          titleNorm: "analytics engineer",
          fingerprint: "1",
          workplace: "remote",
          locations: [{ raw: "Remote EU", city: null, country: null, region: "Europe" }],
        },
        {
          companyName: "B",
          title: "Senior Analytics Engineer",
          titleNorm: "analytics engineer",
          fingerprint: "2",
          workplace: "onsite",
          locations: [{ raw: "Bengaluru", city: "Bengaluru", country: "IN", region: "India" }],
        },
        { companyName: "C", title: "Account Executive", titleNorm: "account executive", fingerprint: "3" },
      ]);
    const s = await marketStats({ titles: ["analytics engineer"], keywords: [] });
    expect(s.postings30d).toBe(2);
    expect(s.regions.map((r) => r.region).sort()).toEqual(["India", "remote:Europe"]);
  });

  it("proposes tracks as approvals, and approving forks a track master resume per track", async () => {
    const exp = await createFact({
      kind: "experience",
      body: { title: "Senior Data Engineer", org: "Northwind", start: "2021-03" },
      source: "resume",
      verified: true,
    });
    const ach = await createFact({
      kind: "achievement",
      body: { text: "Led a 4-person team shipping a metrics layer", experienceRef: exp.ref },
      source: "resume",
      verified: true,
    });
    await createFact({ kind: "logistics", body: { key: "full_name", value: "Priya Raman" }, source: "resume" });

    mock.push(
      toolUse("market_stats", { titles: ["Analytics Engineer"], keywords: ["dbt"] }),
      toolUse("list_tracks", {}),
      submit({
        hypotheses: [
          hyp("Analytics Engineer", [ach.ref]),
          hyp("Data Platform Engineer", [exp.ref]),
          hyp("Solutions Engineer (Data)", [ach.ref]),
          hyp("Product Manager, Data", [exp.ref]),
        ],
        trackReviews: [],
        notes: "",
      }),
    );
    const res = await runStrategist({ mode: "initial" });
    expect(res.status).toBe("succeeded");
    expect(res.created).toHaveLength(4);
    const body = mock.messageRequests[0]!.body as any;
    expect(body.tools.map((t: any) => t.name)).toEqual([
      "market_stats",
      "list_tracks",
      "web_search",
      "web_fetch",
      "submit_result",
    ]);
    expect(body.stream).toBe(true);
    expect(body.output_config.effort).toBe("high");
    expect(JSON.stringify(body.messages[0].content[0])).toContain("Location policy");

    const proposed = await getDb().select().from(tracks);
    expect(proposed.every((t) => t.status === "proposed" && t.approvalId)).toBe(true);
    const first = proposed.find((t) => t.title === "Analytics Engineer")!;
    expect((first.hypothesis as any).transferableEvidence).toEqual([ach.ref]);
    expect((first.hypothesis as any).unknownRefs).toEqual(["f_unknown"]);

    // Approve three (one with an edited search), reject one.
    const ordered = proposed.sort((a, b) => a.title.localeCompare(b.title));
    for (const t of ordered.slice(0, 3)) {
      await decideApproval(t.approvalId!, {
        status: "approved",
        via: "dashboard",
        edits:
          t.title === "Analytics Engineer"
            ? { search: { titles: ["Analytics Engineer", "AE"], keywords: ["dbt"], exclude: [], seniorityTerms: [] } }
            : null,
      });
      await applyApproval(t.approvalId!);
    }
    await decideApproval(ordered[3]!.approvalId!, { status: "rejected", via: "dashboard", reason: "not interested" });
    await applyApproval(ordered[3]!.approvalId!);
    // Applying twice is a no-op.
    await applyApproval(ordered[0]!.approvalId!);

    const after = await getDb().select().from(tracks);
    const active = after.filter((t) => t.status === "active");
    expect(active).toHaveLength(3);
    expect(after.find((t) => t.id === ordered[3]!.id)!.status).toBe("rejected");
    const docs = await getDb().select().from(resumeDocuments);
    expect(docs.filter((d) => d.kind === "master")).toHaveLength(1);
    expect(docs.filter((d) => d.kind === "track")).toHaveLength(3);
    for (const t of active) {
      expect(t.resumeDocumentId).toBeTruthy();
      const doc = docs.find((d) => d.id === t.resumeDocumentId)!;
      expect(doc.trackId).toBe(t.id);
      expect(doc.parentId).toBe(docs.find((d) => d.kind === "master")!.id);
      expect((await headRevision(doc.id)).contentMd).toContain("Senior Data Engineer");
    }
    expect(after.find((t) => t.title === "Analytics Engineer")!.search.titles).toContain("AE");
  });

  it("weekly reviews turn tune/retire recommendations into approvals that apply on approval", async () => {
    const [t] = await getDb()
      .insert(tracks)
      .values({
        title: "Analytics Engineer",
        family: "Data",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: { titles: ["AE"], keywords: [], exclude: [], seniorityTerms: [] },
      })
      .returning();
    mock.push(
      submit({
        hypotheses: [],
        trackReviews: [
          {
            trackId: t!.id,
            recommendation: "tune",
            reason: "few matches",
            searchChanges: {
              titles: ["Analytics Engineer", "Data Analyst II"],
              keywords: ["dbt"],
              exclude: [],
              seniorityTerms: [],
            },
          },
        ],
        notes: "",
      }),
    );
    expect((await runStrategist({ mode: "weekly" })).status).toBe("succeeded");
    const [a] = await getDb().select().from(approvals).where(eq(approvals.kind, "track"));
    expect(a!.title).toContain("Tune track");
    await decideApproval(a!.id, { status: "approved", via: "telegram" });
    await applyApproval(a!.id);
    const [tuned] = await getDb().select().from(tracks).where(eq(tracks.id, t!.id));
    expect(tuned!.search.titles).toContain("Data Analyst II");
  });

  it("skips proposals for a role a track already covers and keeps place words out of exclusions", async () => {
    const [frontend] = await getDb()
      .insert(tracks)
      .values({
        title: "Lead / Head of Frontend – Web3 Trading & DeFi",
        family: "Software Engineering – Frontend",
        seniority: "IC5",
        status: "active",
        hypothesis: {},
        search: { titles: ["Head of Frontend"], keywords: [], exclude: [], seniorityTerms: [] },
      })
      .returning();
    const withPlaces = (h: RoleHypothesis): RoleHypothesis => ({
      ...h,
      search: { ...h.search, exclude: ["intern", "onsite", "relocation required", "US only"] },
    });
    mock.push(
      submit({
        hypotheses: [
          withPlaces(hyp("Lead Frontend Engineer, Web3 (Perps, Prediction Markets)", [])),
          withPlaces(hyp("Founder's Office / Chief of Staff (Crypto, Fintech & AI startups)", [])),
          withPlaces(hyp("Founder's Office / Chief of Staff – Crypto or AI startup", [])),
        ],
        trackReviews: [
          {
            trackId: frontend!.id,
            recommendation: "tune",
            reason: "broaden",
            searchChanges: {
              titles: ["Frontend Lead"],
              keywords: [],
              exclude: ["onsite only", "principal"],
              seniorityTerms: [],
            },
          },
        ],
        notes: "",
      }),
    );
    const res = await runStrategist({ mode: "weekly" });
    expect(res.created).toHaveLength(1);
    expect(res.skipped).toEqual([
      {
        title: "Lead Frontend Engineer, Web3 (Perps, Prediction Markets)",
        duplicateOf: "Lead / Head of Frontend – Web3 Trading & DeFi",
      },
      {
        title: "Founder's Office / Chief of Staff – Crypto or AI startup",
        duplicateOf: "Founder's Office / Chief of Staff (Crypto, Fintech & AI startups)",
      },
    ]);
    const [created] = await getDb().select().from(tracks).where(eq(tracks.id, res.created[0]!));
    expect(created!.search.exclude).toEqual(["intern", "US only"]);
    const [tune] = await getDb()
      .select()
      .from(approvals)
      .where(eq(approvals.title, `Tune track: ${frontend!.title}`));
    expect((tune!.payload as any).searchChanges.exclude).toEqual(["principal"]);
  });

  it("runs one Strategist at a time: proposals first, then reviews", async () => {
    await getPool().query("delete from pgboss.job where name = 'agent.run'");
    expect(await strategistBusy()).toBeNull();
    const first = await requestTrackProposals();
    expect(first).toMatchObject({ queued: true, mode: "initial" });
    // A second click while the first is queued (or running) is refused.
    const second = await requestTrackProposals();
    expect(second).toMatchObject({ queued: false, busySince: expect.any(Date) });

    // Once tracks exist, the Strategist reviews them instead of proposing a fresh set.
    await getPool().query("delete from pgboss.job where name = 'agent.run'");
    await getDb()
      .insert(tracks)
      .values({
        title: "Analytics Engineer",
        family: "Data",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: { titles: [], keywords: [], exclude: [], seniorityTerms: [] },
      });
    expect(await requestTrackProposals()).toMatchObject({ queued: true, mode: "weekly" });

    // A run in progress counts too; one left "running" by a restart long ago doesn't.
    await getPool().query("delete from pgboss.job where name = 'agent.run'");
    const [run] = await getDb()
      .insert(agentRuns)
      .values({ agent: "strategist", status: "running", model: "claude-opus-5-5", effort: "high" })
      .returning();
    expect(await strategistBusy()).not.toBeNull();
    await getDb()
      .update(agentRuns)
      .set({ startedAt: new Date(Date.now() - 2 * 3600_000) })
      .where(eq(agentRuns.id, run!.id));
    expect(await strategistBusy()).toBeNull();
  });
});
