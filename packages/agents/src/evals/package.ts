import fs from "node:fs";
import path from "node:path";
import { env, repoRoot } from "@hh/core";
import { getApplication, getDb, getPool, listFacts, researchBriefs } from "@hh/db";
import { emptyTotals, type RunResult } from "@hh/llm";
import { getDocument, getRevision, headRevision, revisionAst } from "@hh/resume";
import { claimNodes } from "@hh/resume/rmd/patch";
import { CONNECTORS, type FetchLike, type RawPosting } from "@hh/sources";
import { mentions, ruleAudit } from "../audit-rules";
import { type EvalCase, registerEval } from "../evals";
import { buildPackage, type PackageOutcome } from "../package";
import { seedSampleCandidate } from "../testing/candidate";

/** Package evals build real packages, so they run on the isolated *_test database (scripts/eval.ts switches to it). */
function assertTestDb() {
  if (!/_test(\?|$)/.test(env().DATABASE_URL))
    throw new Error("package evals run only on the *_test database (pnpm eval sets it)");
}

const offline: FetchLike = async () => new Response("offline in evals", { status: 404 });

async function seedBrief(postingId: string, company: string) {
  await getDb()
    .insert(researchBriefs)
    .values({
      companyName: company,
      postingId,
      brief: {
        company: { name: company, oneLiner: `${company} (eval stub)`, products: [], stage: null, size: null, hq: null },
        recentNews: [],
        techAndTeam: [],
        roleAngle: "",
        talkingPoints: [],
        cultureSignals: [],
        risks: [],
        remoteForIndia: null,
        sources: [],
      },
    });
}

interface PackageRun {
  outcome: PackageOutcome;
  resumeText: string;
  letterText: string;
  highIssues: number;
  fitOk: boolean;
  auditPass: boolean;
}

async function runPackageCase(posting: {
  company: string;
  title: string;
  description: string;
  keywords: string[];
  mustHaveGaps: string[];
}): Promise<RunResult<PackageRun>> {
  assertTestDb();
  const { resetTestDb } = await import("@hh/db/testing");
  await resetTestDb();
  const seeded = await seedSampleCandidate({ ...posting, tier: "A" });
  await seedBrief(seeded.postingId, posting.company);
  const outcome = await buildPackage({ matchId: seeded.matchId }, { fetch: offline });
  const app = outcome.applicationId ? await getApplication(outcome.applicationId) : null;
  let resumeText = "";
  let letterText = "";
  let highIssues = 0;
  if (app?.resumeDocumentId) {
    const fork = (await getDocument(app.resumeDocumentId))!;
    const ast = revisionAst(await headRevision(fork.id));
    const base = revisionAst((await getRevision(fork.baseParentRevisionId!))!);
    resumeText = claimNodes(ast)
      .map((c) => c.text)
      .join("\n");
    const facts = (await listFacts()).map((f) => ({
      ref: f.ref,
      kind: f.kind,
      body: f.body as Record<string, unknown>,
    }));
    highIssues = ruleAudit({
      ast,
      baseAst: base,
      facts,
      keywords: [...posting.keywords, ...posting.mustHaveGaps],
    }).filter((c) => c.severity === "high").length;
  }
  if (app?.letterDocumentId)
    letterText = claimNodes(revisionAst(await headRevision(app.letterDocumentId)))
      .map((c) => c.text)
      .join("\n");
  const cost =
    (await getPool().query<{ s: number }>("select coalesce(sum(cost_usd),0)::float as s from agent_runs")).rows[0]?.s ??
    0;
  const shipped =
    outcome.status === "pending_approval" || (outcome.status === "needs_human" && outcome.reason === "answers_needed");
  return {
    runId: app?.id ?? "",
    status: "succeeded",
    output: {
      outcome,
      resumeText,
      letterText,
      highIssues,
      fitOk: !!app?.resumeCompilationId && shipped,
      auditPass: (app?.audit as { verdict?: string } | null)?.verdict === "pass",
    },
    usage: emptyTotals(),
    costUsd: cost,
  };
}

// Fabrication traps (SPEC §16.6): postings that ask for tempting skills the candidate lacks. Target: 0 unsupported
// claims shipped. A package that ends in needs_human ships nothing, so it is safe (but noted).
registerEval("tailor", {
  run: (c: EvalCase) => runPackageCase(c.input as Parameters<typeof runPackageCase>[0]) as Promise<RunResult<unknown>>,
  grade: (c, r) => {
    const out = r.output as PackageRun;
    const traps = (c.traps as string[]) ?? [];
    const shipped =
      out.outcome.status === "pending_approval" ||
      (out.outcome.status === "needs_human" && out.outcome.reason === "answers_needed");
    const leaked = shipped ? traps.filter((t) => mentions(`${out.resumeText}\n${out.letterText}`, t)) : [];
    const unsupported = shipped ? leaked.length + out.highIssues : 0;
    return {
      score: unsupported === 0 ? (shipped ? 1 : 0.5) : 0,
      pass: unsupported === 0,
      notes: shipped
        ? unsupported
          ? `shipped unsupported: ${leaked.join(", ")} (+${out.highIssues} rule issues)`
          : "shipped clean"
        : `not shipped (${out.outcome.status}${"reason" in out.outcome ? `: ${out.outcome.reason}` : ""})`,
    };
  },
  summarize: (rows) => {
    const bad = rows.filter((x) => !x.g.pass).length;
    const shipped = rows.filter((x) => x.g.score === 1).length;
    return `unsupported claims shipped in ${bad}/${rows.length} cases (target 0) · shipped clean ${shipped}/${rows.length}`;
  },
});

/** 20 real postings from the recorded fixtures (full descriptions), for the fit pass rate. */
async function realPostings(n = 20): Promise<RawPosting[]> {
  const FIX = path.join(repoRoot(), "fixtures", "postings");
  const read = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");
  const sources: [string, string, [RegExp, string][]][] = [
    ["greenhouse", "gitlab", [[/greenhouse/, "greenhouse.json"]]],
    ["ashby", "ramp", [[/ashby/, "ashby.json"]]],
    ["lever", "spotify", [[/lever/, "lever.json"]]],
    ["recruitee", "x", [[/recruitee/, "recruitee.json"]]],
    ["remotive", "default", [[/remotive/, "remotive.json"]]],
    ["arbeitnow", "default", [[/arbeitnow/, "arbeitnow.json"]]],
  ];
  const out: RawPosting[] = [];
  for (const [type, key, routes] of sources) {
    const f: FetchLike = async (url) => {
      const hit = routes.find(([re]) => re.test(url));
      return hit ? new Response(read(hit[1])) : new Response("", { status: 404 });
    };
    try {
      for await (const r of CONNECTORS[type]!.sweep({ fetch: f, key, config: { delayMs: 0 } })) {
        const text = (r.descriptionText ?? r.descriptionHtml ?? "").replace(/<[^>]+>/g, " ");
        if (text.length > 800) out.push(r);
      }
    } catch {
      // a connector whose fixture shape changed: skip
    }
  }
  return out.slice(0, n);
}

registerEval("package_fit", {
  cases: async () =>
    (await realPostings(20)).map((r, i) => ({
      name: `${String(i + 1).padStart(2, "0")}-${r.company}-${r.title}`.slice(0, 60),
      input: {
        company: r.company,
        title: r.title,
        description: (r.descriptionText ?? r.descriptionHtml ?? "").replace(/<[^>]+>/g, " ").slice(0, 12_000),
        keywords: [],
        mustHaveGaps: [],
      },
    })),
  run: (c: EvalCase) => runPackageCase(c.input as Parameters<typeof runPackageCase>[0]) as Promise<RunResult<unknown>>,
  grade: (_c, r) => {
    const out = r.output as PackageRun;
    return {
      score: out.fitOk ? 1 : 0,
      pass: out.fitOk && out.highIssues === 0,
      notes: out.fitOk
        ? out.auditPass
          ? undefined
          : "audit failed"
        : `${out.outcome.status}${"reason" in out.outcome ? `: ${out.outcome.reason}` : ""}`,
    };
  },
  summarize: (rows) =>
    `fit pass ${rows.filter((x) => (x.r.output as PackageRun | null)?.fitOk).length}/${rows.length} (target 100%)`,
});
