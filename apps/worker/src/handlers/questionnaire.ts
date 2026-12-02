import { finishQuestionnaireWork, interpretAnswer, prepareQuestionnaire } from "@hh/agents";
import { register } from "../registry";

/** The profile questionnaire (ADR 007): the reconciliation, free-text answers and the final write. */
register<{ conversationId: string }>("questionnaire.prepare", async (data, ctx) => {
  const r = await prepareQuestionnaire(data.conversationId);
  ctx.log.info({ conversationId: data.conversationId, ...r }, "questionnaire prepared");
  return r;
});

register<{ conversationId: string; questionId: string }>("questionnaire.interpret", (data) =>
  interpretAnswer(data.conversationId, data.questionId),
);

register<{ conversationId: string }>("questionnaire.finish", async (data, ctx) => {
  const r = await finishQuestionnaireWork(data.conversationId);
  ctx.log.info({ conversationId: data.conversationId, ...r }, "questionnaire finished");
  return r;
});
