import { TrackSearch, WidgetAnswer } from "@hh/core";
import {
  activeVertical,
  answerVerticalQuestion,
  confirmVertical,
  discardVertical,
  editVerticalResult,
  getVertical,
  MAX_REQUEST_CHARS,
  reopenVerticalQuestion,
  retryVertical,
  startVertical,
} from "@hh/db";
import { z } from "zod";
import { verticalView } from "@/lib/vertical";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), request: z.string().trim().min(3).max(MAX_REQUEST_CHARS) }),
  z.object({ action: z.literal("answer"), id: z.string(), questionId: z.string(), answer: WidgetAnswer }),
  z.object({ action: z.literal("reopen"), id: z.string(), questionId: z.string() }),
  z.object({
    action: z.literal("edit"),
    id: z.string(),
    title: z.string().max(120).optional(),
    search: TrackSearch.partial().optional(),
  }),
  z.object({ action: z.literal("confirm"), id: z.string() }),
  z.object({ action: z.literal("retry"), id: z.string() }),
  z.object({ action: z.literal("discard"), id: z.string() }),
]);

/** A new vertical (ADR 010): the one asked for by id, or the one in progress. */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  return Response.json(await verticalView(id ? await getVertical(id) : await activeVertical()));
}

/** Start from a description, answer, go back to a question, edit or confirm the draft, retry a step, discard. */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new Response(parsed.error.issues[0]?.message ?? "bad request", { status: 400 });
  const d = parsed.data;
  try {
    if (d.action === "start") return Response.json(await verticalView(await startVertical(d.request)));
    const v = await getVertical(d.id);
    if (!v) return new Response("vertical not found", { status: 404 });
    if (v.status !== "active") return new Response("this vertical is already finished", { status: 409 });
    if (d.action === "answer") await answerVerticalQuestion(d.id, d.questionId, d.answer);
    else if (d.action === "reopen") await reopenVerticalQuestion(d.id, d.questionId);
    else if (d.action === "edit") await editVerticalResult(d.id, { title: d.title, search: d.search });
    else if (d.action === "confirm") await confirmVertical(d.id);
    else if (d.action === "retry") await retryVertical(d.id);
    else await discardVertical(d.id);
    return Response.json(await verticalView(await getVertical(d.id)));
  } catch (e) {
    return new Response((e as Error).message, { status: 409 });
  }
}
