import { type Fact, listFacts } from "@hh/db";
import { extract } from "@hh/llm";
import type { ResumeAST } from "@hh/resume/rmd/ast";
import { claimNodes } from "@hh/resume/rmd/patch";
import { type AuditClaim, type AuditFact, AuditReport, type ExtraText, ruleAudit } from "./audit-rules";
import { prompt } from "./prompts";

export { AuditClaim, AuditReport, ruleAudit } from "./audit-rules";

function flatten(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join(", ");
  return Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== null && x !== undefined && x !== "")
    .map(([k, x]) => `${k}: ${flatten(x)}`)
    .join("; ");
}

/** The fact list the auditor checks against (stable order, so it caches). */
export function factsContext(facts: Pick<Fact, "ref" | "kind" | "body" | "verified">[]): string {
  const rows = [...facts]
    .filter((f) => f.kind !== "preference" && f.kind !== "constraint")
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref))
    .map((f) => `- [${f.ref}] ${f.kind}${f.verified ? "" : " (unverified)"}: ${flatten(f.body)}`);
  return `## Candidate facts\n${rows.join("\n")}`;
}

/** Resume nodes the Tailor changed relative to the base (track master). */
export function changedClaims(ast: ResumeAST, baseAst: ResumeAST) {
  const base = new Map(claimNodes(baseAst).map((c) => [c.id, c]));
  return claimNodes(ast).filter((c) => {
    const b = base.get(c.id);
    return !b || b.text !== c.text || b.factRefs.join(",") !== c.factRefs.join(",");
  });
}

export interface AuditOutcome {
  report: AuditReport;
  ruleClaims: AuditClaim[];
  runId: string | null;
  pass: boolean;
}

/**
 * A8 Truth Auditor (SPEC §9.8): deterministic rules first, then the LLM audit of every changed claim, letter paragraph
 * and generated answer. Fails closed: if the LLM audit cannot run, the package does not pass.
 */
export async function auditPackage(args: {
  ast: ResumeAST;
  baseAst: ResumeAST;
  keywords: string[];
  extra?: ExtraText[];
  facts?: Fact[];
  entityRef?: { kind: string; id: string } | null;
  parentRunId?: string | null;
}): Promise<AuditOutcome> {
  const facts = args.facts ?? (await listFacts());
  const auditFacts: AuditFact[] = facts.map((f) => ({
    ref: f.ref,
    kind: f.kind,
    body: f.body as Record<string, unknown>,
  }));
  const ruleClaims = ruleAudit({
    ast: args.ast,
    baseAst: args.baseAst,
    facts: auditFacts,
    keywords: args.keywords,
    extra: args.extra,
  });
  const changed = changedClaims(args.ast, args.baseAst).filter(
    (c) => !/skills|technologies|tech stack|tooling/i.test(c.section),
  );
  const extra = args.extra ?? [];
  let llmClaims: AuditClaim[] = [];
  let runId: string | null = null;
  let summary = "Nothing changed beyond the track master; no claims to audit.";
  if (changed.length || extra.length) {
    const lines = [
      ...changed.map((c) => `- node ${c.id} (${c.section}) cites [${c.factRefs.join(", ") || "none"}]: ${c.text}`),
      ...extra.map((e) => `- ${e.kind} ${e.id} cites [${e.factRefs.join(", ") || "none"}]: ${e.text}`),
    ];
    const res = await extract({
      agent: "truth_auditor",
      prompt: prompt("truth_auditor"),
      schema: AuditReport,
      context: factsContext(facts),
      content: `Audit these claims.\n\n<claims>\n${lines.join("\n")}\n</claims>`,
      entityRef: args.entityRef,
      parentRunId: args.parentRunId,
      input: { claims: lines.length },
      maxTokens: 16_000,
    });
    runId = res.runId;
    if (res.status !== "succeeded" || !res.output) {
      llmClaims = [
        {
          nodeId: null,
          text: "audit",
          supportedBy: null,
          issue: "unsupported",
          severity: "high",
          note: `the audit could not run (${res.status}: ${res.error ?? ""}); not publishing unaudited content`,
        },
      ];
      summary = "The audit could not run.";
    } else {
      llmClaims = res.output.claims;
      summary = res.output.summary;
    }
  }
  const claims = [...ruleClaims, ...llmClaims];
  const pass = !claims.some((c) => c.severity === "high");
  return { report: { claims, verdict: pass ? "pass" : "fail", summary }, ruleClaims, runId, pass };
}

/** Feedback for the Tailor's next attempt: one line per high/medium claim. */
export function auditFeedback(report: AuditReport): string[] {
  return report.claims
    .filter((c) => c.severity !== "low")
    .map(
      (c) =>
        `${c.nodeId ?? "resume"}: ${c.issue ?? "issue"} (${c.severity}) — "${c.text.slice(0, 160)}"${c.note ? ` — ${c.note}` : ""}`,
    );
}
