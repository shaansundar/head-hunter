import { answerPackageQuestion, buildPackage, summarizeStyle } from "@hh/agents";
import { llmAvailable } from "@hh/llm";
import { register } from "../registry";

/** Tier A automatically after scoring, tier B on request: research → tailor ⇄ audit → letter → answers → approval. */
register<{ matchId: string; force?: boolean }>("package.build", async (data, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  const r = await buildPackage(data);
  ctx.log.info({ matchId: data.matchId, ...r }, "package");
  // Transient model errors keep the application in packaging; pg-boss retries the job.
  if (r.status === "failed" && r.retryable) throw new Error(r.reason);
  return r;
});

/** The candidate answered a form question that blocked a package. */
register<{ applicationId: string; key: string; humanTaskAnswer: unknown }>("package.answer", async (data, ctx) => {
  const r = await answerPackageQuestion(data);
  ctx.log.info({ applicationId: data.applicationId, key: data.key, status: r.status }, "package answer");
  return r;
});

register<{ kind: "resume" | "letter" | "outreach" | "answers" }>("style.summarize", async (data) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  return summarizeStyle(data.kind);
});
