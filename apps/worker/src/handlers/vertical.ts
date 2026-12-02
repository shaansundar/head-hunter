import { draftVertical, finishVertical, planVertical } from "@hh/agents";
import { register } from "../registry";

/** A new vertical on request (ADR 010): the plan, the draft and the activation. */
register<{ conversationId: string }>("vertical.plan", async (data, ctx) => {
  const r = await planVertical(data.conversationId);
  ctx.log.info({ conversationId: data.conversationId, ...r }, "vertical planned");
  return r;
});

register<{ conversationId: string }>("vertical.draft", async (data, ctx) => {
  const r = await draftVertical(data.conversationId);
  ctx.log.info({ conversationId: data.conversationId, ...r }, "vertical drafted");
  return r;
});

register<{ conversationId: string }>("vertical.finish", async (data, ctx) => {
  const r = await finishVertical(data.conversationId);
  ctx.log.info({ conversationId: data.conversationId, ...r }, "vertical finished");
  return r;
});
