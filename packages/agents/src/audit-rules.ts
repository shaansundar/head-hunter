import type { ResumeAST } from "@hh/resume/rmd/ast";
import { claimNodes, resumeSkills } from "@hh/resume/rmd/patch";
import { z } from "zod";

export const AUDIT_ISSUES = [
  "unsupported",
  "inflated_metric",
  "wrong_date",
  "title_change",
  "skill_not_in_kb",
] as const;

export const AuditClaim = z.object({
  nodeId: z.string().nullable().describe("Resume node id, letter paragraph id, or answer key"),
  text: z.string(),
  supportedBy: z.array(z.string()).nullable().describe("Fact refs that support the claim; null when unsupported"),
  issue: z.enum(AUDIT_ISSUES).nullable(),
  severity: z.enum(["low", "medium", "high"]),
  note: z.string().nullable(),
});
export type AuditClaim = z.infer<typeof AuditClaim>;

export const AuditReport = z.object({
  claims: z.array(AuditClaim).describe("Only claims with an issue, plus any you want to note"),
  verdict: z.enum(["pass", "fail"]),
  summary: z.string(),
});
export type AuditReport = z.infer<typeof AuditReport>;

export interface AuditFact {
  ref: string;
  kind: string;
  body: Record<string, unknown>;
}

export interface ExtraText {
  id: string;
  kind: "letter" | "answer" | "outreach";
  text: string;
  factRefs: string[];
}

function flatten(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(flatten).join(" ");
  if (typeof v === "object")
    return Object.values(v as Record<string, unknown>)
      .map(flatten)
      .join(" ");
  return "";
}

const MULT: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  l: 1e5,
  lakh: 1e5,
  lakhs: 1e5,
  cr: 1e7,
  crore: 1e7,
  crores: 1e7,
};

/**
 * Requests and logistics, not claims: "a 15-minute chat", "talk for 15 minutes", "Thursday at 3pm", "10:30".
 * Real metrics ("from 6 hours to 90 minutes") stay: only durations attached to a meeting ask are dropped.
 */
const ASKS = [
  /\b\d{1,2}[- ]?(?:min|mins|minute|minutes)\b(?=[^.?!]{0,40}\b(?:chat|call|talk|conversation|meeting|catch[- ]up)\b)/gi,
  /\b(?:chat|call|talk|conversation|meeting|catch[- ]up|speak)\b[^.?!]{0,30}?\b\d{1,2}[- ]?(?:min|mins|minute|minutes)\b/gi,
  /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi,
  /\b\d{1,2}:\d{2}\b/g,
];
export function stripAsks(text: string): string {
  return ASKS.reduce((t, re) => t.replace(re, " "), text);
}

/** Numbers stated in a claim, normalized ("2M" = 2000000, "38%" = 38, "300+" = 300, "1,200" = 1200). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  const clean = stripAsks(text.replace(/\[[^\]]*\]\([^)]*\)/g, "").replace(/\{[^}]*\}/g, ""));
  for (const m of clean.matchAll(
    /(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|thousand|mn|m|million|bn|b|billion|lakhs?|l|crores?|cr)?\b/gi,
  )) {
    const n = Number(m[1]!.replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    const mult = m[2] ? (MULT[m[2].toLowerCase()] ?? 1) : 1;
    if (n < 2 && mult === 1) continue;
    out.push(n * mult);
    if (mult !== 1) out.push(n);
  }
  return out;
}

function hasNumber(blob: string, n: number): boolean {
  return numbersIn(blob).some((x) => Math.abs(x - n) < 1e-6 * Math.max(1, Math.abs(n)));
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-term, case-insensitive match that works for "C++", "Node.js", "CI/CD". */
export function mentions(text: string, term: string): boolean {
  const t = term.trim();
  if (t.length < 2) return false;
  return new RegExp(`(^|[^\\w+#.])${esc(t)}($|[^\\w+#])`, "i").test(text);
}

/**
 * Deterministic truth checks (SPEC §9.8, invariant 2). They run before the LLM audit, and anything they flag is
 * `high`: unknown fact refs, numbers not in the cited facts, posting keywords not backed by the cited facts or a skill
 * fact, skills not on the base resume, and changed titles/dates. Only nodes the Tailor changed are checked.
 */
export function ruleAudit(args: {
  ast: ResumeAST;
  baseAst: ResumeAST;
  facts: AuditFact[];
  keywords: string[];
  extra?: ExtraText[];
}): AuditClaim[] {
  const byRef = new Map(args.facts.map((f) => [f.ref, f]));
  const skillFacts = args.facts.filter((f) => f.kind === "skill").map((f) => flatten(f.body).toLowerCase());
  const base = new Map(claimNodes(args.baseAst).map((c) => [c.id, c]));
  const claims: AuditClaim[] = [];
  const check = (id: string, text: string, refs: string[], baseText: string) => {
    const missing = refs.filter((r) => !byRef.has(r));
    if (refs.length === 0 || missing.length) {
      claims.push({
        nodeId: id,
        text,
        supportedBy: null,
        issue: "unsupported",
        severity: "high",
        note: refs.length ? `unknown facts ${missing.join(", ")}` : "no fact cited",
      });
      return;
    }
    const blob = `${refs.map((r) => flatten(byRef.get(r)!.body)).join(" ")} ${baseText}`;
    const badNums = numbersIn(text).filter((n) => !hasNumber(blob, n));
    if (badNums.length) {
      claims.push({
        nodeId: id,
        text,
        supportedBy: refs,
        issue: "inflated_metric",
        severity: "high",
        note: `numbers not in the cited facts: ${badNums.join(", ")}`,
      });
    }
    const lowerBlob = blob.toLowerCase();
    const terms = args.keywords.filter(
      (k) => mentions(text, k) && !mentions(lowerBlob, k) && !skillFacts.some((s) => mentions(s, k)),
    );
    if (terms.length) {
      claims.push({
        nodeId: id,
        text,
        supportedBy: refs,
        issue: "skill_not_in_kb",
        severity: "high",
        note: `claims ${terms.join(", ")} without a supporting fact`,
      });
    }
  };

  for (const c of claimNodes(args.ast)) {
    const b = base.get(c.id);
    if (b && b.text === c.text && b.factRefs.join(",") === c.factRefs.join(",")) continue;
    if (/skills|technologies|tech stack|tooling/i.test(c.section)) continue; // handled below
    const isEntryHeader = args.ast.sections.some((s) => s.blocks.some((x) => x.type === "entry" && x.id === c.id));
    if (isEntryHeader) {
      if (b)
        claims.push({
          nodeId: c.id,
          text: c.text,
          supportedBy: null,
          issue: /\d{4}/.test(c.text) && b.text.split("|")[0] === c.text.split("|")[0] ? "wrong_date" : "title_change",
          severity: "high",
          note: `was "${b.text}"`,
        });
      else
        claims.push({
          nodeId: c.id,
          text: c.text,
          supportedBy: null,
          issue: "title_change",
          severity: "high",
          note: "new entry added by the Tailor",
        });
      continue;
    }
    check(c.id, c.text, c.factRefs, b?.text ?? "");
  }

  const baseSkills = new Set(resumeSkills(args.baseAst).map((s) => s.toLowerCase()));
  for (const s of resumeSkills(args.ast)) {
    if (!baseSkills.has(s.toLowerCase()) && !skillFacts.some((f) => mentions(f, s))) {
      claims.push({
        nodeId: null,
        text: s,
        supportedBy: null,
        issue: "skill_not_in_kb",
        severity: "high",
        note: "skill added to the resume",
      });
    }
  }
  for (const e of args.extra ?? []) check(e.id, e.text, e.factRefs, "");
  return claims;
}
