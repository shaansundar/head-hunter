import { draftOutreach, findContacts, followupSweep, sendEmailStep, startOutreach } from "@hh/agents";
import { gmailClient } from "@hh/browser";
import { enqueue, getSetting } from "@hh/db";
import { createMonid, monidConfigured } from "@hh/integrations";
import { llmAvailable } from "@hh/llm";
import type { WorkerContext } from "../context";
import { register } from "../registry";

export async function linkedinReady() {
  return (await getSetting("browser_sessions")).linkedin?.status === "ok";
}

/** Gmail is the API client or the Gmail screen in the Headhunter Chrome (ADR 006), whichever is set up. */
export async function outreachDeps(ctx: WorkerContext) {
  return { gateway: ctx.gateway, gmail: await gmailClient() };
}

/** A10 for a submitted application, then the first touches. LinkedIn reads run on the browser queue. */
register<{ applicationId: string }>("contacts.find", async (data, ctx) => {
  if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
  if (await linkedinReady()) {
    await enqueue(
      "browser",
      { task: "contacts.find", applicationId: data.applicationId },
      { singletonKey: `contacts:${data.applicationId}` },
    );
    return { routed: "browser" };
  }
  const r = await findContacts(data.applicationId, {
    gateway: ctx.gateway,
    linkedin: null,
    monid: monidConfigured() ? createMonid() : null,
  });
  const drafts = await startOutreach(data.applicationId, r.chosen, { linkedinReady: false });
  ctx.log.info(
    { applicationId: data.applicationId, contacts: r.chosen.length, drafts: drafts.length },
    "contacts found",
  );
  return { contacts: r.chosen, drafts };
});

register<{ threadId: string; step: number; kind: "email_cold" | "email_followup" | "li_invite" | "li_dm" }>(
  "outreach.draft",
  async (data) => {
    if (!(await llmAvailable())) return { skipped: "no LLM access (see hh doctor)" };
    const m = await draftOutreach(data.threadId, data.step, data.kind);
    return { messageId: m?.id ?? null };
  },
);

register<{ messageId: string }>("outreach.send.email", async (data, ctx) =>
  sendEmailStep(data.messageId, await outreachDeps(ctx)),
);

/** Email follow-ups here; LinkedIn acceptance checks and withdrawals on the browser queue. */
register("outreach.followups", async (_d, ctx) => {
  const r = (await llmAvailable())
    ? await followupSweep(await outreachDeps(ctx), { channels: ["email"] })
    : { skipped: true };
  if (await linkedinReady()) await enqueue("browser", { task: "li.sweep" }, { singletonKey: "li-sweep" });
  return r;
});
