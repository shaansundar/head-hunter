import type { Page } from "@hh/browser";
import {
  adapterFor,
  type BrowserManager,
  browser,
  captureEvidence,
  detect,
  type FillAnswer,
  fillAnswers,
  formatSnapshot,
  formValues,
  PageActions,
  type SnapshotElement,
  snapshot,
} from "@hh/browser";
import {
  ActionGateway,
  type Answer,
  type FormQuestion,
  type GatewayResult,
  UncertainOutcomeError,
  Widget,
} from "@hh/core";
import {
  type Application,
  addApplicationEvent,
  approvals,
  enqueue,
  eq,
  getApplication,
  getArtifact,
  getDb,
  getPool,
  jobPostings,
  keyValueMap,
  listFacts,
  openHumanTask,
  PgGatewayStore,
  setApplicationStatus,
  updateApplication,
} from "@hh/db";
import { type GmailApi, readOtpEmail } from "@hh/integrations";
import { defineAgent, resumeSuspendable, startSuspendable, tool } from "@hh/llm";
import { getCompilation } from "@hh/resume";
import { type FetchLike, fetchFormQuestions, formLocator, politeFetch } from "@hh/sources";
import { z } from "zod";
import { buildAnswerSet } from "./answers";
import { auditPackage } from "./auditor";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";
import {
  buildResolver,
  easyApplyFlow,
  type FlowResult,
  keychainSecrets,
  type SecretStore,
  SITE_HINTS,
  workdayFlow,
} from "./sites";

// ---------------------------------------------------------------------------------------------------------------
// Dependencies (set by the worker; tests inject their own)

export interface ApplyDeps {
  gateway: ActionGateway;
  browser?: BrowserManager;
  gmail?: GmailApi | null;
  fetch?: FetchLike;
  secrets?: SecretStore;
}
let deps: ApplyDeps | null = null;
export function setApplyDeps(d: ApplyDeps | null) {
  deps = d;
}
function applyDeps(): ApplyDeps {
  deps ??= { gateway: new ActionGateway({ store: new PgGatewayStore() }) };
  return deps;
}
const bm = () => applyDeps().browser ?? browser();

// ---------------------------------------------------------------------------------------------------------------
// Shared helpers

export type ApplyOutcome =
  | { status: "submitted"; applicationId: string; url: string }
  | { status: "dry_run"; applicationId: string; evidence: string[] }
  | { status: "suspended"; applicationId: string; runId: string }
  | { status: "needs_human"; applicationId: string; reason: string }
  | { status: "blocked"; applicationId: string; reason: string; retryAt?: Date }
  | { status: "skipped"; applicationId: string; reason: string }
  | { status: "failed"; applicationId: string; reason: string };

async function loadApply(applicationId: string) {
  const app = await getApplication(applicationId);
  if (!app) throw new Error(`application ${applicationId} not found`);
  const [posting] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1);
  if (!posting) throw new Error("posting missing");
  return { app, posting };
}

/** Which apply path a posting takes (SPEC §10.1). */
export function flowFor(posting: {
  atsType: string | null;
  applyUrl: string | null;
}): "adapter" | "workday" | "easy_apply" | "agent" {
  if (adapterFor(posting.atsType)) return "adapter";
  if (posting.atsType === "workday") return "workday";
  const host = (() => {
    try {
      return new URL(posting.applyUrl ?? "").hostname;
    } catch {
      return "";
    }
  })();
  if (/linkedin\.com$/.test(host)) return "easy_apply";
  return "agent";
}

function hostSite(url: string | null): string {
  try {
    const h = new URL(url ?? "").hostname;
    return ["naukri", "instahyre", "cutshort", "linkedin"].find((s) => h.includes(s)) ?? h;
  } catch {
    return "web";
  }
}

export function siteKey(posting: { atsType: string | null; applyUrl: string | null }): string {
  if (posting.atsType === "workday" && posting.applyUrl)
    return `workday:${new URL(posting.applyUrl).hostname.split(".")[0]}`;
  if (posting.atsType) return posting.atsType;
  return hostSite(posting.applyUrl);
}

async function artifactPath(compilationId: string | null): Promise<string | null> {
  if (!compilationId) return null;
  const c = await getCompilation(compilationId);
  const a = c?.pdfArtifactId ? await getArtifact(c.pdfArtifactId) : null;
  return a?.path ?? null;
}

export async function packageFiles(app: Application) {
  return {
    resume: await artifactPath(app.resumeCompilationId),
    cover_letter: await artifactPath(app.letterCompilationId),
  };
}

function toFill(a: Answer, questions: FormQuestion[] | null | undefined): FillAnswer {
  const q = questions?.find((x) => x.key === a.key);
  return {
    key: a.key,
    label: a.label,
    type: a.type,
    value: a.value,
    display: a.display,
    standard: q?.standard ?? null,
  };
}

/** Proven ATS (SPEC §6.4): ≥ 10 unassisted successful submissions through a deterministic adapter. */
export async function provenAts(): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ method: string; n: number }>(
    `select a.method, count(*)::int as n from applications a
      where a.method like 'adapter:%' and a.status in ('submitted','confirmed','responded','interviewing','offer','rejected','ghosted')
        and not exists (select 1 from human_tasks h where h.entity_ref->>'id' = a.id)
      group by 1`,
  );
  return Object.fromEntries(rows.map((r) => [r.method.replace(/^adapter:/, ""), r.n]));
}
export const PROVEN_THRESHOLD = 10;
export async function isProvenAts(atsType: string | null | undefined): Promise<boolean> {
  return !!atsType && ((await provenAts())[atsType] ?? 0) >= PROVEN_THRESHOLD;
}

/** Which human-task kind fits a detection. */
function blockerOf(
  d: Awaited<ReturnType<typeof detect>>,
): { kind: "captcha" | "login" | "checkpoint"; text: string } | null {
  if (d.captcha) return { kind: "captcha", text: `A CAPTCHA (${d.captcha}) is blocking the form.` };
  if (d.checkpoint) return { kind: "checkpoint", text: "The site wants a security check." };
  if (d.loginWall) return { kind: "login", text: "The site requires signing in." };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The gated submit (SPEC §10.3): only here is a final submit ever clicked.

export async function submitViaGateway(
  app: Application,
  posting: { companyId: string | null; atsType: string | null; applyUrl: string | null; companyName: string },
  page: Page,
  actions: PageActions,
  ref?: string,
) {
  const gateway = applyDeps().gateway;
  const result: GatewayResult<{ url: string; reason: string | null }> = await gateway.execute({
    type: "application.submit",
    idempotencyKey: app.idempotencyKey,
    target: { kind: "application", id: app.id },
    approvalId: app.approvalId,
    meta: {
      companyId: posting.companyId ?? undefined,
      site: siteKey(posting),
      company: posting.companyName,
      autopilotEligible: await isProvenAts(posting.atsType),
    },
    simulate: async () => {
      const shot = await captureEvidence(page, {
        label: "filled form (dry run)",
        fullPage: true,
        meta: { applicationId: app.id },
      });
      await addApplicationEvent(
        app.id,
        "dry_run",
        { url: page.url(), values: await formValues(page) },
        shot ? [shot] : [],
      );
      return { evidenceArtifactIds: shot ? [shot] : [], result: { url: page.url(), reason: null } };
    },
    perform: async () => {
      const before = await captureEvidence(page, {
        label: "before submit",
        fullPage: true,
        meta: { applicationId: app.id },
      });
      const values = await formValues(page);
      await actions.clickFinalSubmit(ref);
      let d = await detect(page);
      for (let i = 0; i < 20 && !d.confirmation.matched && d.validationErrors.length === 0; i++) {
        await page.waitForTimeout(1000);
        d = await detect(page);
      }
      const after = await captureEvidence(page, {
        label: d.confirmation.matched ? "confirmation" : "after submit",
        fullPage: !d.confirmation.matched,
        meta: { applicationId: app.id },
      });
      const evidence = [before, after].filter(Boolean) as string[];
      if (!d.confirmation.matched && d.validationErrors.length) {
        await addApplicationEvent(app.id, "submit_rejected", { url: d.url, errors: d.validationErrors }, evidence);
        throw new Error(`validation: ${d.validationErrors.join("; ")}`);
      }
      if (!d.confirmation.matched) {
        await addApplicationEvent(app.id, "submit_uncertain", { url: d.url }, evidence);
        throw new UncertainOutcomeError("Clicked submit but saw neither a confirmation nor errors.");
      }
      await addApplicationEvent(app.id, "submitted", { url: d.url, reason: d.confirmation.reason, values }, evidence);
      return {
        externalId: d.url,
        evidenceArtifactIds: evidence,
        result: { url: d.url, reason: d.confirmation.reason },
      };
    },
  });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// A9 Applicant (generic agent)

export const ApplicantInput = z.object({ applicationId: z.string(), note: z.string().nullable().default(null) });
export type ApplicantInput = z.infer<typeof ApplicantInput>;
export const ApplicantResult = z.object({
  outcome: z.enum(["submitted", "dry_run_complete", "needs_human", "aborted"]),
  reason: z.string(),
  blocker: z.enum(["captcha", "login", "checkpoint", "question", "closed", "broken", "other"]).nullable(),
});
export type ApplicantResult = z.infer<typeof ApplicantResult>;

/** The last gateway result per application (the orchestrator trusts this, not the model's claim). */
const lastSubmit = new Map<string, GatewayResult<unknown>>();

async function sessionPage(applicationId: string): Promise<{ page: Page; actions: PageActions }> {
  const { posting } = await loadApply(applicationId);
  const page = await bm().page(applicationId);
  if (page.url() === "about:blank" && posting.applyUrl)
    await page.goto(posting.applyUrl, { waitUntil: "domcontentloaded" });
  const { Pacer, paceFor } = await import("@hh/browser");
  return { page, actions: new PageActions(page, new Pacer(paceFor(siteKey(posting)))) };
}

export const applicantAgent = defineAgent({
  name: "applicant",
  prompt: prompt("applicant"),
  output: ApplicantResult,
  limits: { maxIterations: 60, maxCostUsd: 2 },
  maxTokens: 8000,
  contextEditing: true,
  critical: true,
  tools: (_ctx, input: ApplicantInput) => [
    tool({
      name: "snapshot",
      description:
        "The page as a list of interactive elements with refs (e12), labels, required flags, values, options and errors, plus detected blockers.",
      input: z.object({}),
      run: async () => {
        const { page } = await sessionPage(input.applicationId);
        const d = await detect(page);
        const blockers = [
          d.captcha ? `CAPTCHA: ${d.captcha}` : null,
          d.loginWall ? "login wall" : null,
          d.checkpoint ? "checkpoint" : null,
          d.confirmation.matched ? `CONFIRMATION: ${d.confirmation.reason}` : null,
        ].filter(Boolean);
        return `${formatSnapshot(await snapshot(page))}${blockers.length ? `\nDetected: ${blockers.join("; ")}` : ""}`;
      },
    }),
    tool({
      name: "screenshot",
      description: "A screenshot of the viewport, for when the snapshot is not enough.",
      input: z.object({}),
      run: async () => {
        const { page } = await sessionPage(input.applicationId);
        const png = await page.screenshot({ type: "png" });
        return [
          {
            type: "image" as const,
            source: { type: "base64" as const, media_type: "image/png" as const, data: png.toString("base64") },
          },
        ];
      },
    }),
    tool({
      name: "fill",
      description: "Type a value into a text field (ref from the snapshot).",
      input: z.object({ ref: z.string(), value: z.string() }),
      run: async ({ ref, value }) => (await sessionPage(input.applicationId)).actions.fill(ref, value),
    }),
    tool({
      name: "select",
      description: "Choose an option in a dropdown or combobox by its visible text.",
      input: z.object({ ref: z.string(), option: z.string() }),
      run: async ({ ref, option }) => (await sessionPage(input.applicationId)).actions.select(ref, option),
    }),
    tool({
      name: "check",
      description: "Check or uncheck a checkbox, or pick a radio button.",
      input: z.object({ ref: z.string(), checked: z.boolean() }),
      run: async ({ ref, checked }) => (await sessionPage(input.applicationId)).actions.check(ref, checked),
    }),
    tool({
      name: "upload",
      description: "Upload one of the package's frozen files to a file input, and verify it attached.",
      input: z.object({ ref: z.string(), artifact: z.enum(["resume", "cover_letter"]) }),
      run: async ({ ref, artifact }) => {
        const { app } = await loadApply(input.applicationId);
        const files = await packageFiles(app);
        const file = files[artifact];
        if (!file) return { ok: false, error: `the package has no ${artifact}` };
        return (await sessionPage(input.applicationId)).actions.upload(
          ref,
          file,
          artifact === "resume" ? "resume.pdf" : "cover-letter.pdf",
        );
      },
    }),
    tool({
      name: "click",
      description:
        "Click a button or link (Next, Continue, Add, a Yes/No choice). Refuses the final submit; use submit_application for that.",
      input: z.object({ ref: z.string() }),
      run: async ({ ref }) => (await sessionPage(input.applicationId)).actions.click(ref),
    }),
    tool({
      name: "get_fact",
      description:
        "A logistics or preference value by key (notice_period_days, current_ctc, expected_ctc, current_location, willing_to_relocate, work_authorization, ...), or facts matching a search term.",
      input: z.object({ key: z.string() }),
      run: async ({ key }) => {
        const kv = { ...(await keyValueMap("preference")), ...(await keyValueMap("logistics")) };
        if (kv[key] !== undefined) return { key, value: kv[key] };
        const hits = (await listFacts({ search: key }))
          .slice(0, 8)
          .map((f) => ({ ref: f.ref, kind: f.kind, body: f.body }));
        return hits.length ? { matches: hits } : { key, value: null, note: "not known: use ask_user if required" };
      },
    }),
    tool({
      name: "answer_question",
      description:
        "Answer one form question from the package answers, facts and question bank, or draft one (audited). Returns the value and its confidence.",
      input: z.object({
        question: z.string(),
        field_type: z.enum(["text", "textarea", "select", "multi_select", "boolean", "number", "date"]),
        options: z.array(z.string()).nullable(),
      }),
      run: async ({ question, field_type, options }) => {
        const { app, posting } = await loadApply(input.applicationId);
        const known = (app.answers as Answer[]).find(
          (a) => a.status === "ready" && a.label.trim().toLowerCase() === question.trim().toLowerCase(),
        );
        if (known) return { value: known.display ?? known.value, confidence: known.confidence, source: "package" };
        const q: FormQuestion = {
          key: `agent:${question.slice(0, 60)}`,
          label: question,
          description: null,
          type: field_type,
          required: false,
          options: options?.map((o) => ({ label: o, value: o })) ?? null,
          standard: null,
          group: null,
        };
        const set = await buildAnswerSet({
          applicationId: app.id,
          posting,
          questions: [q],
          resumeArtifactId: null,
          letterArtifactId: null,
          next: "apply",
        });
        const a = set.answers[0]!;
        if (set.generated.length) {
          const audit = await auditPackage({
            ast: { meta: {} as never, sections: [] },
            baseAst: { meta: {} as never, sections: [] },
            keywords: [],
            extra: set.generated,
            entityRef: { kind: "application", id: app.id },
          });
          if (!audit.pass)
            return { value: null, confidence: 0, note: "the drafted answer failed the truth audit: ask_user" };
        }
        return {
          value: a.display ?? a.value,
          confidence: a.confidence,
          source: a.source,
          note: a.note,
          advice: a.confidence < 0.7 ? "low confidence: use ask_user" : undefined,
        };
      },
    }),
    tool({
      name: "ask_user",
      description: "Ask the candidate (dashboard + Telegram). The run pauses until they answer; the page stays open.",
      input: z.object({ question: z.string(), widget: Widget }),
      suspend: async (args, c) => {
        const { posting } = await loadApply(input.applicationId);
        const t = await openHumanTask({
          kind: "question",
          prompt: `${posting.companyName} · ${posting.title}: ${args.question}`,
          widget: args.widget,
          context: { applicationId: input.applicationId },
          entityRef: { kind: "application", id: input.applicationId },
          blockingJob: { agent: "applicant", runId: c.runId, toolUseId: c.toolUseId },
          expiresInMinutes: 24 * 60,
        });
        return { note: t.id };
      },
    }),
    tool({
      name: "read_otp_email",
      description:
        "Poll Gmail for a verification code or link from a sender (e.g. 'myworkday.com'), for up to 2 minutes.",
      input: z.object({ sender_hint: z.string(), since_minutes: z.number().default(15) }),
      run: async ({ sender_hint, since_minutes }) => {
        const gmail = applyDeps().gmail;
        if (!gmail) return { found: false, note: "Gmail is not connected: use ask_user for the code" };
        const r = await readOtpEmail(gmail, {
          senderHint: sender_hint,
          since: new Date(Date.now() - since_minutes * 60_000),
          timeoutMs: 120_000,
          pollMs: 5_000,
        });
        return r ? { found: true, code: r.code, link: r.link } : { found: false };
      },
    }),
    tool({
      name: "submit_application",
      description:
        "Submit the application through the approval/policy gateway. Returns performed (with confirmation), dry_run, blocked, or failed with errors.",
      input: z.object({ ref: z.string().nullable().describe("The final submit button's ref, or null to auto-detect") }),
      run: async ({ ref }) => {
        const { app, posting } = await loadApply(input.applicationId);
        const { page, actions } = await sessionPage(input.applicationId);
        const r = await submitViaGateway(app, posting, page, actions, ref ?? undefined);
        lastSubmit.set(app.id, r);
        if (r.status === "performed")
          return r.dryRun
            ? {
                status: "dry_run",
                note: "Everything is filled; the submit was simulated (dry run). Finish with outcome dry_run_complete.",
              }
            : { status: "performed", confirmation: r.outcome.result };
        if (r.status === "failed")
          return {
            status: "failed",
            error: r.error,
            uncertain: r.uncertain,
            next: r.uncertain
              ? "Do not resubmit. Finish with needs_human."
              : "Fix the errors, then call submit_application again.",
          };
        if (r.status === "blocked")
          return { status: "blocked", reason: r.reason, detail: r.detail, next: "Finish with needs_human." };
        return { status: "duplicate", note: "Already submitted. Finish with outcome submitted." };
      },
    }),
  ],
  context: async () => {
    const { buildMasterProfile, profileToContext } = await import("@hh/db");
    return profileToContext(await buildMasterProfile(), { includeLogistics: true });
  },
  task: async (input: ApplicantInput) => {
    const { app, posting } = await loadApply(input.applicationId);
    const answers = (app.answers as Answer[]).filter((a) => a.status === "ready" && a.type !== "file");
    return [
      `Apply to: ${posting.title} at ${posting.companyName}`,
      `Apply URL: ${posting.applyUrl ?? "(the current page)"}`,
      "The page is already open; start with `snapshot`.",
      "Package answers (use these as-is):",
      ...answers.map(
        (a) => `- ${a.label}: ${a.display ?? (Array.isArray(a.value) ? a.value.join(", ") : String(a.value))}`,
      ),
      "Files: `resume` (tailored PDF)" + (app.letterCompilationId ? " and `cover_letter`." : "."),
      SITE_HINTS[siteKey(posting)] ? `\nSite notes: ${SITE_HINTS[siteKey(posting)]}` : "",
      input.note ? `\nNote from the orchestrator: ${input.note}` : "",
    ].join("\n");
  },
});

registerAgent({
  name: "applicant",
  description: "A9: complete an application form in the browser and submit through the gateway.",
  input: ApplicantInput,
  run: (input, opts) =>
    startSuspendable(applicantAgent, input, { entityRef: { kind: "application", id: input.applicationId }, ...opts }),
  // Answers arrive on agent.resume; the browser work must run on the browser queue.
  resume: async (runId, answers) => {
    const [row] = (
      await getPool().query<{ entity_ref: { id: string } | null }>("select entity_ref from agent_runs where id = $1", [
        runId,
      ])
    ).rows;
    await enqueue("browser", { task: "apply.resume", runId, answers, applicationId: row?.entity_ref?.id ?? null });
    return {
      runId,
      status: "suspended",
      output: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 } as never,
      costUsd: 0,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Orchestration (the `browser` queue's apply task)

/** Pre-flight (SPEC §10.2). Returns a reason when the application must not proceed. */
export async function preflight(
  app: Application,
  posting: typeof jobPostings.$inferSelect,
  fetchImpl: FetchLike,
): Promise<{ ok: true } | { ok: false; reason: string; closed?: boolean }> {
  if (!["approved", "queued", "needs_human", "in_progress"].includes(app.status))
    return { ok: false, reason: `application is ${app.status}` };
  if (app.approvalId) {
    const [a] = await getDb().select().from(approvals).where(eq(approvals.id, app.approvalId)).limit(1);
    if (a?.status !== "approved") return { ok: false, reason: "the package is not approved" };
  }
  if (!(await artifactPath(app.resumeCompilationId))) return { ok: false, reason: "no fitted resume PDF" };
  const meta = app.packageMeta as { letterNeeded?: boolean };
  if (meta.letterNeeded && !(await artifactPath(app.letterCompilationId)))
    return { ok: false, reason: "the cover letter is missing" };
  const open = (app.answers as Answer[]).filter((a) => a.status === "needs_user" && a.required);
  if (open.length) return { ok: false, reason: `unanswered questions: ${open.map((a) => a.label).join("; ")}` };
  if (posting.status === "closed") return { ok: false, reason: "the posting is closed", closed: true };
  // Re-fetch: the posting must still be open.
  try {
    if (formLocator(posting)) await fetchFormQuestions(fetchImpl, posting);
    else if (posting.applyUrl && /^https?:/.test(posting.applyUrl)) {
      const r = await fetchImpl(posting.applyUrl, { method: "GET" });
      if (r.status === 404 || r.status === 410) return { ok: false, reason: "the posting is gone (404)", closed: true };
    }
  } catch (e) {
    if (/\b(404|410)\b/.test((e as Error).message))
      return { ok: false, reason: "the posting is gone (404)", closed: true };
  }
  return { ok: true };
}

/** Custom questions found on the page: answered from facts/bank/drafts (audited), else asked of the candidate. */
async function answerUnhandled(
  app: Application,
  posting: typeof jobPostings.$inferSelect,
  unhandled: SnapshotElement[],
) {
  const qs: FormQuestion[] = unhandled
    .filter((e) => e.role !== "file" && e.type !== "password")
    .map((e) => ({
      key: e.name ?? e.ref,
      label: e.label.replace(/\s*[*✱]\s*$/, "").trim(),
      description: e.error,
      type:
        e.role === "combobox"
          ? "select"
          : e.role === "checkbox"
            ? e.name && unhandled.filter((x) => x.name === e.name).length > 1
              ? "multi_select"
              : "boolean"
            : e.role === "radio"
              ? "select"
              : e.tag === "textarea"
                ? "textarea"
                : e.type === "number"
                  ? "number"
                  : "text",
      required: true,
      options: e.options
        ? e.options
            .filter((o) => o && !/^(select|choose|please select)/i.test(o) && !o.startsWith("…"))
            .map((o) => ({ label: o, value: o }))
        : null,
      standard: null,
      group: e.group,
    }));
  const set = await buildAnswerSet({
    applicationId: app.id,
    posting,
    questions: qs,
    resumeArtifactId: null,
    letterArtifactId: null,
    next: "apply",
  });
  let answers = set.answers;
  if (set.generated.length) {
    const audit = await auditPackage({
      ast: { meta: {} as never, sections: [] },
      baseAst: { meta: {} as never, sections: [] },
      keywords: [],
      extra: set.generated,
      entityRef: { kind: "application", id: app.id },
    });
    const bad = new Set(audit.report.claims.filter((c) => c.severity === "high").map((c) => c.nodeId));
    answers = answers.map((a) => (bad.has(a.key) ? { ...a, status: "needs_user", note: "failed the truth audit" } : a));
  }
  const merged = [...(app.answers as Answer[]).filter((a) => !answers.some((x) => x.key === a.key)), ...answers];
  await updateApplication(app.id, { answers: merged });
  return { answers, openTasks: set.openTasks, questions: qs };
}

async function finish(app: Application, outcome: ApplyOutcome, dry: boolean): Promise<ApplyOutcome> {
  const cur = (await getApplication(app.id))!.status;
  const live = !dry && cur === "in_progress";
  switch (outcome.status) {
    case "submitted":
      await setApplicationStatus(app.id, "submitted", {
        set: { submittedAt: new Date(), confirmation: { url: outcome.url, level: "form" }, lastError: null },
        data: { url: outcome.url },
      });
      await enqueue(
        "application.verify",
        { applicationId: app.id, step: "email" },
        { startAfter: 10 * 60, singletonKey: `verify-email:${app.id}` },
      );
      await enqueue(
        "application.verify",
        { applicationId: app.id, step: "human" },
        { startAfter: 48 * 3600, singletonKey: `verify-human:${app.id}` },
      );
      // Outreach starts once the application is in (SPEC §11.3: step 1 can say "I've applied").
      await enqueue("contacts.find", { applicationId: app.id }, { singletonKey: `contacts:${app.id}` });
      break;
    case "dry_run":
      await addApplicationEvent(app.id, "dry_run_complete", { evidence: outcome.evidence });
      break;
    case "blocked": {
      // Deferred by policy before anything was sent: back to the queue, retried when allowed.
      if (live) await setApplicationStatus(app.id, "queued", { data: { reason: outcome.reason } });
      const wait = outcome.retryAt ? Math.max(60, Math.ceil((outcome.retryAt.getTime() - Date.now()) / 1000)) : 3600;
      await enqueue(
        "browser",
        { task: "apply", applicationId: app.id },
        { startAfter: wait, singletonKey: `apply:${app.id}` },
      );
      await addApplicationEvent(app.id, "deferred", {
        reason: outcome.reason,
        retryAt: outcome.retryAt?.toISOString() ?? null,
      });
      break;
    }
    case "needs_human":
      // An uncertain submit is an incident: autopilot for applying switches off (SPEC §6.4).
      if (outcome.reason.startsWith("submit outcome uncertain"))
        await (await import("./autopilot")).demoteChannel("apply", outcome.reason);
      if (live)
        await setApplicationStatus(app.id, "needs_human", {
          set: { lastError: outcome.reason },
          data: { reason: outcome.reason },
        });
      else {
        await updateApplication(app.id, { lastError: outcome.reason });
        await addApplicationEvent(app.id, "needs_human", { reason: outcome.reason });
      }
      break;
    case "failed":
      if (live)
        await setApplicationStatus(app.id, "failed", {
          set: { lastError: outcome.reason },
          data: { reason: outcome.reason },
        });
      else await addApplicationEvent(app.id, "failed", { reason: outcome.reason });
      break;
    default:
      break;
  }
  return outcome;
}

/**
 * Applies to an approved package (SPEC §10): pre-flight → open the form → deterministic adapter (Greenhouse, Lever,
 * Ashby) with custom questions answered → gated submit → evidence; the A9 agent takes over for unknown forms,
 * leftovers and validation errors. Dry-run fills everything and simulates the submit.
 */
const AFTER_SUBMIT = new Set([
  "submitted",
  "confirmed",
  "responded",
  "interviewing",
  "offer",
  "rejected",
  "ghosted",
  "withdrawn",
  "rejected_by_user",
  "abandoned",
]);

export async function applyNow(
  applicationId: string,
  opts: { flow?: "adapter" | "workday" | "easy_apply" | "agent" } = {},
): Promise<ApplyOutcome> {
  const d = applyDeps();
  let { app, posting } = await loadApply(applicationId);
  // A re-run (a retried or usage-limit-deferred job) never applies twice: past submission there is nothing to do.
  if (AFTER_SUBMIT.has(app.status)) {
    return { status: "skipped", applicationId, reason: `already ${app.status}` };
  }
  const pf = await preflight(app, posting, d.fetch ?? politeFetch());
  if (!pf.ok) {
    if (pf.closed && ["approved", "queued", "needs_human"].includes(app.status)) {
      await setApplicationStatus(app.id, "withdrawn", { data: { reason: pf.reason } });
      return { status: "skipped", applicationId, reason: pf.reason };
    }
    return finish(app, { status: "needs_human", applicationId, reason: pf.reason }, true);
  }
  const dry = await applyDeps().gateway.dryRunFor("apply");
  if (!dry) {
    if (app.status === "approved" || app.status === "needs_human") app = await setApplicationStatus(app.id, "queued");
    if (app.status === "queued")
      app = await setApplicationStatus(app.id, "in_progress", { set: { attempts: app.attempts + 1 } });
  }
  const files = await packageFiles(app);
  const questions = (app.packageMeta as { questions?: FormQuestion[] | null }).questions;
  const chosen = opts.flow ?? flowFor(posting);
  const adapter = chosen === "adapter" ? adapterFor(posting.atsType) : null;
  if (adapter) await updateApplication(app.id, { method: `adapter:${adapter.ats}` });
  else if (chosen === "agent") await updateApplication(app.id, { method: "agent" });
  let suspended = false;
  try {
    const outcome = await bm().withPage(
      siteKey(posting),
      async (page, pacer): Promise<ApplyOutcome> => {
        const actions = new PageActions(page, pacer);
        let note: string | null = null;
        const flow = chosen;
        if (flow === "workday" || flow === "easy_apply") {
          await updateApplication(app.id, {
            method: `adapter:${flow === "workday" ? "workday" : "linkedin_easy_apply"}`,
          });
          const run = () =>
            flow === "workday"
              ? workdayFlow({
                  page,
                  actions,
                  app,
                  posting,
                  files,
                  gateway: d.gateway,
                  gmail: d.gmail ?? null,
                  secrets: d.secrets ?? keychainSecrets,
                })
              : easyApplyFlow({ page, actions, app, posting, files });
          let r: FlowResult = await run();
          if (r.status === "needs_answers") {
            const extra = await answerUnhandled(app, posting, r.fields);
            if (extra.openTasks.length)
              return {
                status: "needs_human",
                applicationId,
                reason: `waiting for answers: ${extra.questions.map((q) => q.label).join("; ")}`,
              };
            app = (await getApplication(app.id))!;
            const { driveWizard } = await import("@hh/browser");
            const again = await driveWizard(page, actions, { resolve: await buildResolver(app), files });
            r =
              again.status === "ready_to_submit"
                ? { status: "ready", ref: again.ref, corrections: again.corrections }
                : again.status === "needs_answers"
                  ? {
                      status: "needs_human",
                      reason: `still unanswered: ${again.fields.map((f) => f.label).join("; ")}`,
                    }
                  : { status: "needs_human", reason: again.status === "stuck" ? again.reason : again.status };
          }
          if (r.status === "dry_run") return { status: "dry_run", applicationId, evidence: r.evidence };
          if (r.status === "needs_human") return { status: "needs_human", applicationId, reason: r.reason };
          if (r.status === "confirmed")
            return {
              status: "needs_human",
              applicationId,
              reason: "the site shows a confirmation without our submit: check it",
            };
          if (r.corrections.length) await addApplicationEvent(app.id, "corrections", { corrections: r.corrections });
          const res = await submitViaGateway(app, posting, page, actions, r.ref);
          const mapped = mapGateway(app.id, res);
          if (mapped) return mapped;
          note = `Submitting failed with: ${(res as { error?: string }).error}. Fix the fields and submit again.`;
        } else if (adapter) {
          await adapter.open(page, actions, posting.applyUrl!);
          const blocker = blockerOf(await detect(page));
          if (blocker) return blockForHuman(app, blocker);
          const ready = (app.answers as Answer[]).filter((a) => a.status === "ready").map((a) => toFill(a, questions));
          let report = await adapter.fill(page, actions, { answers: ready, files });
          if (report.unhandled.length) {
            const extra = await answerUnhandled(app, posting, report.unhandled);
            if (extra.openTasks.length)
              return {
                status: "needs_human",
                applicationId,
                reason: `waiting for answers: ${extra.questions.map((q) => q.label).join("; ")}`,
              };
            const more = extra.answers.filter((a) => a.status === "ready").map((a) => toFill(a, extra.questions));
            report = await fillAnswers(page, actions, more, files);
          }
          const requiredMissing = report.missing.filter(
            (m) => (app.answers as Answer[]).find((a) => a.key === m.key)?.required,
          );
          if (report.unhandled.length || requiredMissing.length) {
            note = `The adapter could not fill: ${[...report.unhandled.map((e) => e.label), ...requiredMissing.map((m) => `${m.label} (${m.reason})`)].join("; ")}. Fill these, then submit.`;
          } else {
            const blocker2 = blockerOf(await detect(page));
            if (blocker2) return blockForHuman(app, blocker2);
            const r = await submitViaGateway(app, posting, page, actions);
            const mapped = mapGateway(app.id, r);
            if (mapped) return mapped;
            note = `Submitting failed with: ${(r as { error?: string }).error}. Fix the fields and submit again.`;
          }
        } else if (posting.applyUrl && note === null) {
          await page.goto(posting.applyUrl, { waitUntil: "domcontentloaded" });
          const blocker = blockerOf(await detect(page));
          if (blocker) return blockForHuman(app, blocker);
        }
        // Generic agent (A9) on the same page.
        lastSubmit.delete(app.id);
        const run = await startSuspendable(
          applicantAgent,
          { applicationId: app.id, note },
          { entityRef: { kind: "application", id: app.id } },
        );
        if (run.status === "suspended") {
          suspended = true;
          return { status: "suspended", applicationId, runId: run.runId };
        }
        return agentOutcome(app.id, run.output, run.status, run.error);
      },
      { sessionKey: app.id, keepOpen: true },
    );
    return await finish(app, outcome, dry);
  } finally {
    if (!suspended) await bm().closeSession(app.id);
  }
}

/** Resumes a suspended Applicant run (browser queue) with the candidate's answers. */
export async function resumeApply(
  runId: string,
  answers: Record<string, unknown>,
  applicationId: string,
): Promise<ApplyOutcome> {
  const { app, posting } = await loadApply(applicationId);
  const dry = await applyDeps().gateway.dryRunFor("apply");
  let suspended = false;
  try {
    const outcome = await bm().withPage(
      siteKey(posting),
      async (): Promise<ApplyOutcome> => {
        const run = await resumeSuspendable(applicantAgent, runId, answers, {
          entityRef: { kind: "application", id: app.id },
        });
        if (run.status === "suspended") {
          suspended = true;
          return { status: "suspended", applicationId, runId };
        }
        return agentOutcome(app.id, run.output, run.status, run.error);
      },
      { sessionKey: app.id, keepOpen: true },
    );
    return await finish(app, outcome, dry);
  } finally {
    if (!suspended) await bm().closeSession(app.id);
  }
}

function mapGateway(applicationId: string, r: GatewayResult<unknown>): ApplyOutcome | null {
  if (r.status === "performed" && !r.dryRun)
    return { status: "submitted", applicationId, url: (r.outcome.result as { url: string }).url };
  if (r.status === "performed")
    return { status: "dry_run", applicationId, evidence: r.outcome.evidenceArtifactIds ?? [] };
  if (r.status === "duplicate")
    return { status: "skipped", applicationId, reason: "already submitted (idempotency key)" };
  if (r.status === "blocked")
    return r.retryAt
      ? { status: "blocked", applicationId, reason: `${r.reason}: ${r.detail}`, retryAt: r.retryAt }
      : { status: "needs_human", applicationId, reason: `${r.reason}: ${r.detail}` };
  if (r.uncertain)
    return { status: "needs_human", applicationId, reason: "submit outcome uncertain: check before retrying" };
  return null; // definite failure: the agent gets a chance to fix the fields
}

/** Maps the agent's finish to an outcome, trusting the gateway's record over the model. */
function agentOutcome(
  applicationId: string,
  out: ApplicantResult | null,
  status: string,
  error?: string,
): ApplyOutcome {
  const r = lastSubmit.get(applicationId);
  lastSubmit.delete(applicationId);
  if (r) {
    const m = mapGateway(applicationId, r);
    if (m) return m;
  }
  if (!out) return { status: "failed", applicationId, reason: `applicant ${status}: ${error ?? ""}`.trim() };
  if (out.outcome === "aborted") return { status: "failed", applicationId, reason: out.reason };
  return { status: "needs_human", applicationId, reason: out.reason };
}

async function blockForHuman(
  app: Application,
  b: { kind: "captcha" | "login" | "checkpoint"; text: string },
): Promise<ApplyOutcome> {
  const { posting } = await loadApply(app.id);
  await openHumanTask({
    kind: b.kind,
    prompt: `${posting.companyName} · ${posting.title}: ${b.text} Finish it in the Headhunter Chrome window, then mark this done to resume the application.`,
    widget: {
      type: "single_select",
      options: [
        { value: "done", label: "Done, resume" },
        { value: "skip", label: "Skip this application" },
      ],
    },
    entityRef: { kind: "application", id: app.id },
    blockingJob: { queue: "browser", data: { task: "apply", applicationId: app.id } },
    expiresInMinutes: 24 * 60,
    priority: "high",
  });
  return { status: "needs_human", applicationId: app.id, reason: b.text };
}
