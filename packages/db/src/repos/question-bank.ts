import { createHash } from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { getDb } from "../client";
import { questionBank } from "../schema";

export type QuestionBankEntry = typeof questionBank.$inferSelect;

/** Normalizes a form question so the same question on different forms maps to one entry. */
export function normalizeQuestion(q: string): string {
  return q
    .toLowerCase()
    .replace(/\(optional\)|\(required\)|\*/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\b(please|kindly)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function questionHash(q: string, scope = "global", scopeValue: string | null = null): string {
  return createHash("sha1")
    .update(`${scope}:${scopeValue ?? ""}:${normalizeQuestion(q)}`)
    .digest("hex");
}

export async function findAnswer(q: string, scopes: { company?: string; ats?: string } = {}) {
  const candidates = [
    scopes.company ? questionHash(q, "company", scopes.company) : null,
    scopes.ats ? questionHash(q, "ats", scopes.ats) : null,
    questionHash(q),
  ].filter(Boolean) as string[];
  for (const h of candidates) {
    const [row] = await getDb().select().from(questionBank).where(eq(questionBank.questionNormHash, h)).limit(1);
    if (row) return row;
  }
  return null;
}

export async function upsertAnswer(args: {
  question: string;
  answer: unknown;
  answerType?: string;
  scope?: "global" | "company" | "ats";
  scopeValue?: string | null;
  source?: string;
  confidence?: number;
}) {
  const scope = args.scope ?? "global";
  const hash = questionHash(args.question, scope, args.scopeValue ?? null);
  const [row] = await getDb()
    .insert(questionBank)
    .values({
      questionNormHash: hash,
      question: args.question,
      answer: args.answer as object,
      answerType: args.answerType ?? "text",
      scope,
      scopeValue: args.scopeValue ?? null,
      source: args.source ?? "user",
      confidence: args.confidence ?? 1,
    })
    .onConflictDoUpdate({
      target: questionBank.questionNormHash,
      set: {
        answer: args.answer as object,
        answerType: args.answerType ?? "text",
        source: args.source ?? "user",
        confidence: args.confidence ?? 1,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row!;
}

export async function markAnswerUsed(id: string) {
  await getDb()
    .update(questionBank)
    .set({ timesUsed: sql`${questionBank.timesUsed} + 1`, lastUsedAt: new Date() })
    .where(eq(questionBank.id, id));
}

export async function listQuestionBank() {
  return getDb().select().from(questionBank).orderBy(desc(questionBank.updatedAt));
}
