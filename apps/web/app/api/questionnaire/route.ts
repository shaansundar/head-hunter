import { WidgetAnswer } from "@hh/core";
import {
  answerQuestion,
  finishQuestionnaire,
  getQuestionnaire,
  latestQuestionnaire,
  retryQuestionnaire,
  skipLinkedIn,
  startQuestionnaire,
} from "@hh/db";
import { z } from "zod";
import { questionnaireView } from "@/lib/questionnaire";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), fresh: z.boolean().optional() }),
  z.object({ action: z.literal("answer"), id: z.string(), questionId: z.string(), answer: WidgetAnswer }),
  z.object({ action: z.literal("skipLinkedIn"), id: z.string() }),
  z.object({ action: z.literal("retry"), id: z.string() }),
  z.object({ action: z.literal("finish"), id: z.string() }),
]);

/** The profile questionnaire (ADR 007): its current state. */
export async function GET() {
  return Response.json(await questionnaireView(await latestQuestionnaire()));
}

/** Start (LinkedIn is read in the background), answer, skip LinkedIn, retry a failed step, finish. */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const d = parsed.data;
  if (d.action === "start") return Response.json(await questionnaireView(await startQuestionnaire({ fresh: d.fresh })));
  const q = await getQuestionnaire(d.id);
  if (q?.status !== "active") return new Response("questionnaire not found or already finished", { status: 409 });
  if (d.action === "answer") {
    if (q.state.phase !== "asking") return new Response(`not asking (${q.state.phase})`, { status: 409 });
    if (!q.state.questions.some((x) => x.id === d.questionId))
      return new Response("question not found", { status: 404 });
    await answerQuestion(d.id, d.questionId, d.answer);
  } else if (d.action === "skipLinkedIn") await skipLinkedIn(d.id);
  else if (d.action === "retry") await retryQuestionnaire(d.id);
  else if (d.action === "finish") await finishQuestionnaire(d.id);
  return Response.json(await questionnaireView(await getQuestionnaire(d.id)));
}
