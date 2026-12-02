import {
  applyNow,
  checkSessions,
  discoverWithBrowser,
  findContacts,
  followupSweep,
  portalCheck,
  questionnaireReadLinkedIn,
  resumeApply,
  sendLinkedInStep,
  setApplyDeps,
  startOutreach,
  verifyApplication,
} from "@hh/agents";
import { gmailClient } from "@hh/browser";
import { createMonid, monidConfigured } from "@hh/integrations";
import { register } from "../registry";

type BrowserTask =
  | { task: "apply"; applicationId: string; humanTaskAnswer?: { kind: string; value?: unknown } }
  | { task: "apply.resume"; runId: string; answers: Record<string, unknown>; applicationId: string }
  | { task: "portal.check"; applicationId: string }
  | { task: "session.check" }
  | { task: "discover"; sourceId: string }
  | { task: "contacts.find"; applicationId: string }
  | { task: "li.send"; messageId: string }
  | { task: "li.sweep" }
  | { task: "linkedin.self"; conversationId: string };

/**
 * The single browser queue (concurrency 1, SPEC §6.2): applying, resuming suspended Applicant runs, portal checks,
 * session checks and logged-in discovery all share the one Chrome profile.
 */
register<BrowserTask>("browser", async (data, ctx) => {
  // Per job: Gmail may have been signed in (or out) since the last one.
  setApplyDeps({ gateway: ctx.gateway, gmail: await gmailClient() });
  switch (data.task) {
    case "apply": {
      if (data.humanTaskAnswer?.kind === "value" && data.humanTaskAnswer.value === "skip")
        return { skipped: "the candidate skipped it" };
      const r = await applyNow(data.applicationId);
      ctx.log.info(
        { applicationId: data.applicationId, status: r.status, reason: "reason" in r ? r.reason : undefined },
        "apply",
      );
      return r;
    }
    case "apply.resume":
      return resumeApply(data.runId, data.answers, data.applicationId);
    case "portal.check":
      return portalCheck(data.applicationId);
    case "session.check":
      return checkSessions();
    case "discover": {
      const r = await discoverWithBrowser(data.sourceId);
      ctx.log.info({ sourceId: data.sourceId, ...r }, "browser discovery");
      return r;
    }
    case "contacts.find": {
      const linkedin = { gateway: ctx.gateway };
      const r = await findContacts(data.applicationId, {
        gateway: ctx.gateway,
        linkedin,
        monid: monidConfigured() ? createMonid() : null,
      });
      const drafts = await startOutreach(data.applicationId, r.chosen, { linkedinReady: true });
      return { contacts: r.chosen, drafts };
    }
    case "li.send":
      return sendLinkedInStep(data.messageId, { gateway: ctx.gateway, linkedin: { gateway: ctx.gateway } });
    case "li.sweep":
      return followupSweep({ gateway: ctx.gateway, linkedin: { gateway: ctx.gateway } }, { channels: ["linkedin"] });
    case "linkedin.self":
      // The profile questionnaire reads the owner's own LinkedIn profile (ADR 007).
      return questionnaireReadLinkedIn(data.conversationId, { gateway: ctx.gateway });
    default:
      return { skipped: "unknown browser task" };
  }
});

register<{ applicationId: string; step: "email" | "portal" | "human"; humanTaskAnswer?: unknown }>(
  "application.verify",
  (data) => verifyApplication(data),
);
