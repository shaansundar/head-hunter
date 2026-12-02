import { type Answer, type FormQuestion, formatIST, WidgetAnswer } from "@hh/core";
import {
  type Application,
  addApplicationEvent,
  companies,
  createApproval,
  ensureApplication,
  eq,
  getApplication,
  getDb,
  getSetting,
  jobPostings,
  matches,
  setApplicationStatus,
  tracks,
  updateApplication,
  upsertAnswer,
} from "@hh/db";
import {
  commitRevision,
  compileRevision,
  createDocument,
  ensureMasterDocument,
  forkDiff,
  forkDocument,
  getDocument,
  getRevision,
  headRevision,
  revisionAst,
} from "@hh/resume";
import type { ResumeAST } from "@hh/resume/rmd/ast";
import { type FetchLike, fetchFormQuestions, politeFetch } from "@hh/sources";
import { applyUserAnswer, buildAnswerSet } from "./answers";
import { onApprovalDecided } from "./approvals";
import type { ExtraText } from "./audit-rules";
import { auditFeedback, auditPackage } from "./auditor";
import { researchFor } from "./researcher";
import { type LetterDraft, loadPackageContext, runTailor, summarizeCompilation } from "./tailor";

export interface PackageDeps {
  fetch?: FetchLike;
  now?: Date;
}

export type PackageOutcome =
  | { status: "pending_approval"; applicationId: string; approvalId: string }
  | { status: "needs_human"; applicationId: string; reason: string; tasks?: string[] }
  | { status: "skipped"; applicationId?: string; reason: string }
  | { status: "failed"; applicationId: string; reason: string; retryable?: boolean };

function letterAst(base: ResumeAST, draft: LetterDraft, company: string, now: Date): ResumeAST {
  return {
    meta: {
      ...base.meta,
      template: "letter",
      page_budget: 1,
      kind: "letter",
      extra: {
        date: formatIST(now, { dateStyle: "long", timeStyle: undefined }),
        recipient: draft.recipient ?? `Hiring team, ${company}`,
      },
    },
    sections: [
      {
        id: "letter",
        title: "Letter",
        attrs: {},
        blocks: draft.paragraphs.map((p, i) => ({
          type: "paragraph" as const,
          id: `p${i + 1}`,
          text: p.text.trim(),
          attrs: { fact: p.factRefs.join(",") },
        })),
      },
    ],
  };
}

function letterWanted(
  policy: "when_asked" | "always" | "never",
  questions: FormQuestion[] | null,
  description: string,
): boolean {
  if (policy === "always") return true;
  if (policy === "never") return false;
  if (questions?.some((q) => q.standard === "cover_letter" && q.required)) return true;
  return /cover letter/i.test(description) && !/no cover letter/i.test(description);
}

/** Moves an application to needs_human with a reason (from wherever it is in packaging). */
async function needsHuman(app: Application, reason: string, data: Record<string, unknown> = {}) {
  await setApplicationStatus(app.id, "needs_human", { data: { reason, ...data }, set: { lastError: reason } });
  return { status: "needs_human" as const, applicationId: app.id, reason };
}

/**
 * `package.build` (SPEC §6.1, §9.8, §10.2): research → job fork → Tailor ⇄ Truth Auditor (≤ 2 loops) with fitting →
 * cover letter → answer set → approval(kind=application) with the PDF on Telegram. Never publishes a PDF that failed
 * fit or audit; those become needs_human.
 */
export async function buildPackage(
  input: { matchId: string; force?: boolean },
  deps: PackageDeps = {},
): Promise<PackageOutcome> {
  const now = deps.now ?? new Date();
  const [match] = await getDb().select().from(matches).where(eq(matches.id, input.matchId)).limit(1);
  if (!match) return { status: "skipped", reason: "match not found" };
  const [posting] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, match.postingId)).limit(1);
  const [track] = await getDb().select().from(tracks).where(eq(tracks.id, match.trackId)).limit(1);
  if (!posting || !track) return { status: "skipped", reason: "posting or track missing" };
  if (posting.status === "closed") return { status: "skipped", reason: "posting is closed" };
  if (match.eligibility === "ineligible") return { status: "skipped", reason: "ineligible for the location policy" };
  if (!input.force && track.status !== "active") return { status: "skipped", reason: `track is ${track.status}` };
  if (posting.companyId) {
    const [co] = await getDb().select().from(companies).where(eq(companies.id, posting.companyId)).limit(1);
    if (co?.blocklisted) return { status: "skipped", reason: "company is blocklisted" };
  }

  const { app: existing } = await ensureApplication({ postingId: posting.id, matchId: match.id, trackId: track.id });
  if (!["draft", "needs_human", "packaging"].includes(existing.status)) {
    return { status: "skipped", applicationId: existing.id, reason: `already ${existing.status}` };
  }
  let app = await setApplicationStatus(existing.id, "packaging", {
    data: { matchId: match.id, tier: match.tier },
    set: { matchId: match.id, trackId: track.id, lastError: null },
  });

  // 1. Research (cached per company). A failed brief does not block the package.
  const research = await researchFor(posting.id);
  if (research.briefId) app = await updateApplication(app.id, { researchBriefId: research.briefId });
  if (research.status !== "succeeded")
    await addApplicationEvent(app.id, "research_failed", { status: research.status });

  // 2. Job fork from the track master (or the master).
  if (!app.resumeDocumentId) {
    const baseId = track.resumeDocumentId ?? (await ensureMasterDocument()).id;
    const { doc } = await forkDocument(baseId, {
      kind: "job",
      title: `${posting.companyName} · ${posting.title}`,
      trackId: track.id,
      postingId: posting.id,
    });
    app = await updateApplication(app.id, { resumeDocumentId: doc.id });
  }
  const fork = (await getDocument(app.resumeDocumentId!))!;
  const baseRev = fork.baseParentRevisionId ? await getRevision(fork.baseParentRevisionId) : null;
  const baseAst = baseRev ? revisionAst(baseRev) : revisionAst(await headRevision(fork.id));

  // 3. Form questions (Greenhouse/Lever/Ashby expose them), which also tell us whether a letter is required.
  let questions: FormQuestion[] | null = null;
  try {
    questions = (await fetchFormQuestions(deps.fetch ?? politeFetch(), posting))?.questions ?? null;
  } catch (e) {
    await addApplicationEvent(app.id, "questions_unavailable", { error: (e as Error).message });
  }
  const policy = await getSetting("packaging");
  const letterNeeded = letterWanted(policy.letter, questions, posting.descriptionMd);

  // 4. Tailor ⇄ Truth Auditor, with fitting.
  const rationale = (match.rationale ?? {}) as { keywords?: string[]; mustHaveGaps?: string[] };
  const auditKeywords = [...new Set([...(rationale.keywords ?? []), ...(rationale.mustHaveGaps ?? [])])];
  let feedback: string[] = [];
  let resumeCompilationId: string | null = null;
  let resumePdf: string | null = null;
  let letterCompilationId: string | null = null;
  let letterPdf: string | null = null;
  let audit: Awaited<ReturnType<typeof auditPackage>> | null = null;
  let tailorOut: Awaited<ReturnType<typeof runTailor>>["output"] = null;
  for (let attempt = 0; attempt <= policy.maxAuditLoops; attempt++) {
    const res = await runTailor({ applicationId: app.id, letterNeeded, auditFeedback: feedback });
    if (res.status !== "succeeded" || !res.output) {
      // Transient (rate limit, overload): stay in packaging and let the queue retry the job.
      if (res.retryable)
        return { status: "failed", applicationId: app.id, reason: res.error ?? res.status, retryable: true };
      return needsHuman(app, `tailor ${res.status}: ${res.error ?? ""}`.trim());
    }
    tailorOut = res.output;
    const head = await headRevision(fork.id);
    const comp = await compileRevision(head.id, {
      atsType: posting.atsType,
      keywords: rationale.keywords ?? [],
      autofit: true,
    });
    if (comp.status !== "ok" || !comp.pdfArtifactId) {
      const s = summarizeCompilation(comp);
      if (attempt < policy.maxAuditLoops) {
        feedback = [
          `The resume does not fit (${comp.status}): ${s.violations.join("; ") || s.error}. Trim lower-priority bullets.`,
        ];
        continue;
      }
      return needsHuman(app, "fit_failed", { fit: s });
    }
    resumeCompilationId = comp.id;
    resumePdf = comp.pdfArtifactId;

    // Letter as its own document (kind=letter), compiled with the letter template.
    let extra: ExtraText[] = [];
    letterCompilationId = null;
    letterPdf = null;
    if (letterNeeded && res.output.letter?.paragraphs.length) {
      const ast = letterAst(revisionAst(head), res.output.letter, posting.companyName, now);
      let letterDocId = app.letterDocumentId;
      if (letterDocId)
        await commitRevision(
          letterDocId,
          { ast },
          { author: "agent:tailor", message: `letter attempt ${attempt + 1}` },
        );
      else {
        const { doc } = await createDocument({
          kind: "letter",
          title: `Cover letter · ${posting.companyName} · ${posting.title}`,
          ast,
          templateName: "letter",
          postingId: posting.id,
          trackId: track.id,
          author: "agent:tailor",
        });
        letterDocId = doc.id;
        app = await updateApplication(app.id, { letterDocumentId: doc.id });
      }
      const lc = await compileRevision((await headRevision(letterDocId)).id, { templateName: "letter", autofit: true });
      if (lc.status === "ok" && lc.pdfArtifactId) {
        letterCompilationId = lc.id;
        letterPdf = lc.pdfArtifactId;
      }
      extra = res.output.letter.paragraphs.map((p, i) => ({
        id: `letter:p${i + 1}`,
        kind: "letter" as const,
        text: p.text,
        factRefs: p.factRefs,
      }));
    }

    audit = await auditPackage({
      ast: revisionAst(head),
      baseAst,
      keywords: auditKeywords,
      extra,
      entityRef: { kind: "application", id: app.id },
      parentRunId: res.runId,
    });
    await addApplicationEvent(app.id, "audit", {
      attempt: attempt + 1,
      verdict: audit.report.verdict,
      issues: audit.report.claims.length,
    });
    if (audit.pass) break;
    if (attempt === policy.maxAuditLoops) {
      await updateApplication(app.id, { audit: audit.report, resumeRevisionId: head.id });
      return needsHuman(app, "audit_failed", { claims: audit.report.claims.slice(0, 10) });
    }
    feedback = auditFeedback(audit.report);
  }
  if (letterNeeded && !letterPdf) return needsHuman(app, "letter_failed");

  // 5. Answers (drafted answers are audited; failures go to the candidate).
  const head = await headRevision(fork.id);
  const built = await buildAnswerSet({
    applicationId: app.id,
    posting,
    questions: questions ?? [],
    resumeArtifactId: resumePdf,
    letterArtifactId: letterPdf,
  });
  let answers = built.answers;
  if (built.generated.length) {
    const ansAudit = await auditPackage({
      ast: revisionAst(head),
      baseAst: revisionAst(head),
      keywords: auditKeywords,
      extra: built.generated,
      entityRef: { kind: "application", id: app.id },
    });
    const bad = new Set(ansAudit.report.claims.filter((c) => c.severity === "high").map((c) => c.nodeId));
    answers = answers.map((a) =>
      bad.has(a.key) ? { ...a, status: a.required ? "needs_user" : "skipped", note: "failed the truth audit" } : a,
    );
  }

  app = await updateApplication(app.id, {
    resumeRevisionId: head.id,
    resumeCompilationId,
    letterCompilationId,
    answers,
    audit: audit?.report ?? null,
    method: questions ? `adapter:${posting.atsType}` : "agent",
    packageMeta: {
      questions,
      letterNeeded,
      tailor: tailorOut
        ? {
            changes: tailorOut.changes,
            coveredKeywords: tailorOut.coveredKeywords,
            missingKeywords: tailorOut.missingKeywords,
          }
        : null,
      builtAt: now.toISOString(),
    },
  });
  const waiting = answers.filter((a) => a.status === "needs_user");
  if (waiting.length) {
    await needsHuman(app, "answers_needed", { questions: waiting.map((a) => a.label) });
    return { status: "needs_human", applicationId: app.id, reason: "answers_needed", tasks: built.openTasks };
  }
  return finalizePackage(app.id);
}

/** package_ready → approval(kind=application) with the frozen package, the PDF attached on Telegram. */
export async function finalizePackage(applicationId: string): Promise<PackageOutcome> {
  let app = (await getApplication(applicationId))!;
  if (app.status === "needs_human")
    app = await setApplicationStatus(app.id, "packaging", { data: { reason: "answers complete" } });
  app = await setApplicationStatus(app.id, "package_ready");
  const ctx = await loadPackageContext(app.id);
  const { posting, match, rationale } = ctx;
  const diff = app.resumeDocumentId ? await forkDiff(app.resumeDocumentId).catch(() => null) : null;
  const resumeComp = app.resumeCompilationId ? summarizeCompilationRow(app.resumeCompilationId) : null;
  const answers = app.answers as Answer[];
  const meta = app.packageMeta as { tailor?: { changes?: string; missingKeywords?: string[] } | null };
  const payload = {
    applicationId: app.id,
    postingId: posting.id,
    matchId: match?.id ?? null,
    company: posting.companyName,
    title: posting.title,
    applyUrl: posting.applyUrl,
    atsType: posting.atsType,
    score: match?.score ? Math.round(match.score) : null,
    tier: match?.tier ?? null,
    why: rationale.pivotAngle ?? (rationale.strengths ?? []).slice(0, 2).join("; "),
    changes: meta.tailor?.changes ?? null,
    missingKeywords: meta.tailor?.missingKeywords ?? [],
    resumeRevisionId: app.resumeRevisionId,
    resumeCompilationId: app.resumeCompilationId,
    letterCompilationId: app.letterCompilationId,
    pdfArtifactId: (await resumeComp)?.pdfArtifactId ?? null,
    letterPdfArtifactId: app.letterCompilationId
      ? ((await summarizeCompilationRow(app.letterCompilationId))?.pdfArtifactId ?? null)
      : null,
    diffHunks: diff?.ours.length ?? 0,
    answers: answers
      .filter((a) => a.status === "ready")
      .map((a) => ({
        q: a.label,
        a: a.display ?? (Array.isArray(a.value) ? a.value.join(", ") : String(a.value ?? "")),
        source: a.source,
      })),
    audit: app.audit
      ? { verdict: (app.audit as { verdict: string }).verdict, summary: (app.audit as { summary: string }).summary }
      : null,
  };
  const approval = await createApproval({
    kind: "application",
    title: `Apply: ${posting.companyName} · ${posting.title}`,
    entityRef: { kind: "application", id: app.id },
    payload,
    tier: match?.tier ?? null,
    expiresInHours: 7 * 24,
    notify: {
      body: [
        payload.score !== null ? `Score ${payload.score} (tier ${payload.tier})` : null,
        payload.why ? `Why: ${payload.why}` : null,
        payload.changes ? `Tailoring: ${payload.changes}` : null,
        `${payload.answers.length} form answers ready${payload.letterPdfArtifactId ? " · cover letter attached in the dashboard" : ""}`,
      ]
        .filter(Boolean)
        .join("\n"),
      attachments: payload.pdfArtifactId ? [payload.pdfArtifactId] : [],
      link: `/jobs/${posting.id}`,
      priority: match?.tier === "A" ? "high" : "normal",
    },
  });
  await setApplicationStatus(app.id, "pending_approval", {
    set: { approvalId: approval.id },
    data: { approvalId: approval.id },
  });
  // Autopilot (SPEC §6.4): tier-A packages for a proven ATS are approved automatically; everything else waits.
  const modes = await getSetting("channel_modes");
  if (modes.apply === "autopilot" && match?.tier === "A") {
    const { isProvenAts } = await import("./applicant");
    if (await isProvenAts(posting.atsType)) {
      const { decideAndApply } = await import("@hh/db");
      await decideAndApply(approval.id, {
        status: "approved",
        via: "autopilot",
        reason: `autopilot: ${posting.atsType} is a proven ATS`,
      });
    }
  }
  return { status: "pending_approval", applicationId: app.id, approvalId: approval.id };
}

async function summarizeCompilationRow(id: string) {
  const { getCompilation } = await import("@hh/resume");
  return getCompilation(id);
}

/**
 * `package.answer`: the candidate answered a form question. Packaging questions finish the package once none remain;
 * apply-time questions (`next: "apply"`) are added to the answer set and the apply re-runs.
 */
export async function answerPackageQuestion(data: {
  applicationId: string;
  key: string;
  humanTaskAnswer: unknown;
  next?: "package" | "apply";
  label?: string;
  type?: string;
}): Promise<PackageOutcome | { status: "waiting"; remaining: number } | { status: "apply_requeued" }> {
  const app = await getApplication(data.applicationId);
  if (!app) return { status: "skipped", reason: "application not found" };
  const parsed = WidgetAnswer.safeParse(data.humanTaskAnswer);
  const a = parsed.success ? parsed.data : { kind: "value" as const, value: data.humanTaskAnswer };
  const meta = app.packageMeta as { questions?: FormQuestion[] | null };
  let answers = app.answers as Answer[];
  let target = answers.find((x) => x.key === data.key);
  if (!target) {
    // A question discovered at apply time: add it to the answer set.
    target = {
      key: data.key,
      label: data.label ?? data.key,
      type: (data.type as Answer["type"]) ?? "text",
      required: true,
      value: null,
      display: null,
      source: "user",
      factRefs: [],
      confidence: 0,
      status: "needs_user",
      note: "asked at apply time",
      humanTaskId: null,
    };
    answers = [...answers, target];
  }
  if (a.kind === "skip") {
    answers = answers.map((x) => (x.key === data.key ? { ...x, status: "skipped" as const, humanTaskId: null } : x));
  } else {
    const raw = a.kind === "explain" ? a.text : a.value;
    answers = applyUserAnswer(answers, data.key, raw, meta.questions ?? undefined);
    await upsertAnswer({
      question: target.label,
      answer: { value: raw },
      answerType: target.type,
      source: "user",
      confidence: 1,
    });
  }
  await updateApplication(app.id, { answers });
  await addApplicationEvent(app.id, "answer", { key: data.key, label: target.label });
  const remaining = answers.filter((x) => x.status === "needs_user" && x.required).length;
  if (data.next === "apply") {
    if (remaining === 0) {
      const { enqueue } = await import("@hh/db");
      await enqueue("browser", { task: "apply", applicationId: app.id }, { singletonKey: `apply:${app.id}` });
      return { status: "apply_requeued" };
    }
    return { status: "waiting", remaining };
  }
  if (remaining > 0 || app.status !== "needs_human") return { status: "waiting", remaining };
  return finalizePackage(app.id);
}

/**
 * Rebuilds a package the owner asked to redo before it is applied (ADR 011: e.g. made under older layout rules).
 * The application goes back to packaging and the package job runs again on its job fork. The Tailor picks up from
 * the fork's current revision, so a fresh approval follows. Nothing past submission can be rebuilt.
 */
export async function repackageApplication(applicationId: string, reason: string) {
  const app = await getApplication(applicationId);
  if (!app) throw new Error(`application ${applicationId} not found`);
  if (!app.matchId) throw new Error("the application has no match to package from");
  if (!["approved", "pending_approval", "needs_human"].includes(app.status))
    throw new Error(`a package can be rebuilt only before applying (it is ${app.status})`);
  const { enqueue, getPool } = await import("@hh/db");
  const { rows } = await getPool().query(
    `select 1 from pgboss.job where name = 'browser' and singleton_key = $1 and state in ('created', 'retry', 'active')`,
    [`apply:${app.id}`],
  );
  if (rows.length) throw new Error("an apply job for this application is queued or running: wait for it");
  await setApplicationStatus(app.id, "packaging", { data: { reason } });
  await enqueue("package.build", { matchId: app.matchId, force: true }, { singletonKey: `pkg:${app.postingId}` });
  return { applicationId: app.id, matchId: app.matchId };
}

// Approval decisions on packages (SPEC §6.4): approved → ready for the Applicant (Phase 8); rejected → learning signal.
onApprovalDecided("application", async (a) => {
  const ref = a.entityRef as { kind: string; id: string } | null;
  if (ref?.kind !== "application") return { skipped: "not an application approval" };
  const app = await getApplication(ref.id);
  if (!app) return { skipped: "application gone" };
  if (a.status === "approved") {
    const edits = (a.edits ?? null) as { answers?: Record<string, unknown> } | null;
    let answers = app.answers as Answer[];
    for (const [key, value] of Object.entries(edits?.answers ?? {})) answers = applyUserAnswer(answers, key, value);
    await setApplicationStatus(app.id, "approved", { set: { answers }, data: { via: a.decidedVia } });
    // The Applicant runs on the single browser queue (SPEC §6.2).
    const { enqueue } = await import("@hh/db");
    await enqueue("browser", { task: "apply", applicationId: app.id }, { singletonKey: `apply:${app.id}` });
    return { status: "approved" };
  }
  if (a.status === "rejected") {
    await setApplicationStatus(app.id, "rejected_by_user", { data: { reason: a.reason, chip: a.reasonChip } });
    if (app.matchId) {
      const { setVerdict } = await import("./scorer");
      await setVerdict(app.matchId, "skip", a.reasonChip ?? a.reason ?? "rejected at package review");
    }
    return { status: "rejected" };
  }
  return { skipped: a.status };
});

// An approved account creation (Workday tenant) resumes the application that needed it.
onApprovalDecided("account", async (a) => {
  const appId = (a.payload as { applicationId?: string }).applicationId;
  if (a.status !== "approved" || !appId) return { skipped: a.status };
  const { enqueue } = await import("@hh/db");
  await enqueue("browser", { task: "apply", applicationId: appId }, { singletonKey: `apply:${appId}` });
  return { requeued: appId };
});
