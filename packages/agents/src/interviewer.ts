import { FACT_BODIES, FactKind, INTERVIEW_SECTIONS, InterviewSection, LocationPolicySchema, Widget } from "@hh/core";
import {
  buildMasterProfile,
  conversationMessages,
  conversations,
  createFact,
  eq,
  getDb,
  profileToContext,
  publish,
  setKeyValueFact,
  setSetting,
  updateFact,
} from "@hh/db";
import { defineAgent, resumeSuspendable, startSuspendable, tool } from "@hh/llm";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const InterviewInput = z.object({
  conversationId: z.string(),
  section: InterviewSection,
});
export type InterviewInput = z.infer<typeof InterviewInput>;

export const InterviewResult = z.object({
  section: z.string(),
  summary: z.string(),
  factsSaved: z.number(),
  openQuestions: z.array(z.string()),
});

async function getConversation(id: string) {
  const [c] = await getDb().select().from(conversations).where(eq(conversations.id, id)).limit(1);
  if (!c) throw new Error(`conversation ${id} not found`);
  return c;
}

/** Creates (or returns) the single interview conversation. */
export async function ensureInterviewConversation(): Promise<string> {
  const [existing] = await getDb().select().from(conversations).where(eq(conversations.kind, "interview")).limit(1);
  if (existing) return existing.id;
  const [c] = await getDb()
    .insert(conversations)
    .values({ kind: "interview", title: "Career interview", state: { sections: {} } })
    .returning();
  return c!.id;
}

export const interviewerAgent = defineAgent({
  name: "interviewer",
  prompt: prompt("interviewer"),
  output: InterviewResult,
  limits: { maxIterations: 60, maxCostUsd: 2 },
  tools: (ctx, input: InterviewInput) => [
    tool({
      name: "get_profile",
      description: "Return the current candidate profile, fact refs and the list of missing fields.",
      input: z.object({}),
      run: async () => {
        const p = await buildMasterProfile();
        return `${profileToContext(p, { includeLogistics: true })}\n\nMissing: ${p.completeness.missing.join(", ") || "nothing"}`;
      },
    }),
    tool({
      name: "ask_user",
      description:
        "Ask the candidate one question with a typed widget. The run pauses until they answer. Widgets: single_select{options[{value,label}]}, multi_select{options}, scale{min,max,minLabel,maxLabel}, short_text, long_text, number{unit}, money_range{currency}, date, rank{items}, confirm_fact{factRef,summary}.",
      input: z.object({
        question: z.string(),
        why: z.string().optional(),
        widget: Widget,
      }),
      suspend: async (args, c) => {
        const [msg] = await getDb()
          .insert(conversationMessages)
          .values({
            conversationId: input.conversationId,
            role: "assistant",
            kind: "question",
            content: { question: args.question, why: args.why ?? null, widget: args.widget },
            runId: c.runId,
            toolUseId: c.toolUseId ?? null,
            section: input.section,
          })
          .returning();
        await publish({ type: "interview.question", conversationId: input.conversationId, messageId: msg!.id });
        return { note: msg!.id };
      },
    }),
    tool({
      name: "save_fact",
      description:
        "Save a new fact the candidate stated. kinds: experience, achievement (body.experienceRef = the experience ref), skill, education, certification, project, publication, award, story (STAR), link, constraint.",
      input: z.object({ kind: FactKind, body: z.record(z.string(), z.unknown()), quote: z.string().optional() }),
      run: async ({ kind, body, quote }) => {
        const parsed = FACT_BODIES[kind].safeParse(body);
        if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
        const f = await createFact({
          kind,
          body: parsed.data as Record<string, unknown>,
          source: "interview",
          sourceRef: input.conversationId,
          provenance: { runId: ctx.runId, quote: quote ?? null, section: input.section },
        });
        return { saved: f.ref, subject: f.subject };
      },
    }),
    tool({
      name: "update_fact",
      description: "Correct or extend an existing fact by its ref (fields given replace existing ones).",
      input: z.object({ ref: z.string(), body: z.record(z.string(), z.unknown()) }),
      run: async ({ ref, body }) => {
        const f = await updateFact(ref, { body, verified: true }, "interview");
        return { updated: f.ref, subject: f.subject };
      },
    }),
    tool({
      name: "set_preference",
      description:
        "Record a preference or logistics answer as a key/value. kind=logistics for form answers (CTC, notice period...). key=location_policy with a full policy object updates the location policy setting.",
      input: z.object({
        kind: z.enum(["preference", "logistics"]),
        key: z.string(),
        value: z.unknown(),
        note: z.string().optional(),
      }),
      run: async ({ kind, key, value, note }) => {
        if (key === "location_policy") {
          const p = LocationPolicySchema.safeParse(value);
          if (!p.success) return { error: "location_policy must match the policy schema" };
          await setSetting("location_policy", p.data);
        }
        const f = await setKeyValueFact(kind, key, value, "interview", {
          note,
          provenance: { runId: ctx.runId, section: input.section },
        });
        return { saved: f.ref };
      },
    }),
    tool({
      name: "complete_section",
      description: "Mark the current interview section complete with a short summary.",
      input: z.object({ section: InterviewSection, summary: z.string() }),
      run: async ({ section, summary }) => {
        const c = await getConversation(input.conversationId);
        const state = (c.state ?? {}) as { sections?: Record<string, unknown> };
        const sections = {
          ...(state.sections ?? {}),
          [section]: { status: "done", summary, at: new Date().toISOString() },
        };
        await getDb()
          .update(conversations)
          .set({ state: { ...state, sections } })
          .where(eq(conversations.id, input.conversationId));
        await publish({ type: "interview.section", conversationId: input.conversationId, section });
        return { ok: true };
      },
    }),
  ],
  context: async () => profileToContext(await buildMasterProfile(), { includeLogistics: true }),
  task: async (input: InterviewInput) => {
    const c = await getConversation(input.conversationId);
    const done = Object.keys(((c.state ?? {}) as { sections?: Record<string, unknown> }).sections ?? {});
    return `Work on the "${input.section}" section of the interview.\nSections already done: ${done.join(", ") || "none"}.\nAll sections: ${INTERVIEW_SECTIONS.join(", ")}.`;
  },
});

export async function startInterview(input: InterviewInput) {
  await getDb().update(conversations).set({ status: "active" }).where(eq(conversations.id, input.conversationId));
  const res = await startSuspendable(interviewerAgent, input, {
    entityRef: { kind: "conversation", id: input.conversationId },
  });
  await getDb()
    .update(conversations)
    .set({ currentRunId: res.runId })
    .where(eq(conversations.id, input.conversationId));
  return res;
}

export async function resumeInterview(runId: string, answers: Record<string, unknown>) {
  return resumeSuspendable(interviewerAgent, runId, answers);
}

registerAgent({
  name: "interviewer",
  description: "A2: structured interview; asks typed questions and records facts.",
  input: InterviewInput,
  run: (input) => startInterview(input),
  resume: (runId, answers) => resumeInterview(runId, answers),
});
