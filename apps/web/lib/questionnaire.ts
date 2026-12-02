import type { QuestionnaireState } from "@hh/core";
import { getSetting, keyValueMap, type Questionnaire } from "@hh/db";

/** What the questionnaire screen needs (ADR 007): the state plus what the review shows and any Claude pause. */
export interface QuestionnaireView {
  id: string;
  status: string;
  state: QuestionnaireState;
  /** Claude's usage limit pauses model work until then (the wait screens say so). */
  llmPausedUntil: string | null;
  known: { logistics: Record<string, unknown>; preference: Record<string, unknown> };
}

export async function questionnaireView(q: Questionnaire | null): Promise<QuestionnaireView | null> {
  if (!q) return null;
  const pause = await getSetting("llm_pause");
  return {
    id: q.id,
    status: q.status,
    state: q.state,
    llmPausedUntil: pause.until && new Date(pause.until) > new Date() ? pause.until : null,
    known: { logistics: await keyValueMap("logistics"), preference: await keyValueMap("preference") },
  };
}
