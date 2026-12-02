import { importGithub, questionnaireImport, runProfileBuilder } from "@hh/agents";
import { eq, getDb, profileImports, publish } from "@hh/db";
import { register } from "../registry";

interface ProfileImportJob {
  importId?: string;
  source?: "resume" | "github" | "linkedin";
  username?: string;
  /** Set when the import belongs to the profile questionnaire (extract only; it writes the facts itself). */
  questionnaireId?: string;
}

register<ProfileImportJob>("profile.import", async (data, ctx) => {
  if (data.source === "github" && data.username) {
    const res = await importGithub(data.username);
    ctx.log.info({ ...res }, "github import done");
    if (data.importId) {
      await getDb()
        .update(profileImports)
        .set({ status: "done", factCount: res.projects + res.skills, extracted: res })
        .where(eq(profileImports.id, data.importId));
      await publish({ type: "profile.imported", importId: data.importId });
    }
    return res;
  }
  if (!data.importId) throw new Error("profile.import needs importId");
  if (data.questionnaireId) {
    const r = await questionnaireImport(
      data.importId,
      data.questionnaireId,
      data.source === "linkedin" ? "linkedin" : "resume",
    );
    ctx.log.info(
      { importId: data.importId, source: data.source ?? "resume", status: r.status },
      "questionnaire import",
    );
    return { runId: r.runId, status: r.status };
  }
  const res = await runProfileBuilder(data.importId);
  ctx.log.info(
    { importId: data.importId, status: res.status, facts: res.factCount, cost: res.costUsd },
    "resume import",
  );
  if (res.status === "failed" && res.retryable) throw new Error(res.error ?? "retryable");
  return { runId: res.runId, status: res.status, factCount: res.factCount };
});
