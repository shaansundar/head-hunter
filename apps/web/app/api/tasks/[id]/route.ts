import { WidgetAnswer } from "@hh/core";
import { resolveAndResume, upsertAnswer } from "@hh/db";
import { z } from "zod";

/** Answers a human task; the blocked job or agent run resumes in the worker. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = z.object({ answer: WidgetAnswer, remember: z.boolean().optional() }).safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  try {
    const t = await resolveAndResume(id, parsed.data.answer);
    // Answers to form questions go into the question bank for reuse.
    if (t.kind === "question" && parsed.data.remember !== false && parsed.data.answer.kind !== "skip") {
      const a = parsed.data.answer;
      await upsertAnswer({ question: t.prompt, answer: a.kind === "explain" ? a.text : a.value, source: "human_task" });
    }
    return Response.json({ ok: true });
  } catch (e) {
    return new Response((e as Error).message, { status: 409 });
  }
}
