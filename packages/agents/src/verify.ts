import {
  type Application,
  addApplicationEvent,
  applications,
  enqueue,
  eq,
  getApplication,
  getDb,
  getPool,
  jobPostings,
  openHumanTask,
  setApplicationStatus,
} from "@hh/db";
import { ATS_SENDER_DOMAINS, senderDomain } from "@hh/integrations";
import { addEntityLinker, onTriaged } from "./triage";

const LATER = ["submitted", "confirmed", "responded", "interviewing", "offer", "rejected", "ghosted"];

/** Submitted applications an email could be about: by sender (ATS or company domain), company name and title. */
export async function matchApplicationForEmail(e: {
  from: string;
  subject: string;
  bodyText: string;
  receivedAt: Date;
}): Promise<Application | null> {
  const { rows } = await getPool().query<{
    id: string;
    company_name: string;
    title: string;
    company_domain: string | null;
    submitted_at: Date | null;
  }>(
    `select a.id, p.company_name, p.title, c.domain as company_domain, a.submitted_at
       from applications a join job_postings p on p.id = a.posting_id left join companies c on c.id = p.company_id
      where a.status = any($1) order by a.submitted_at desc nulls last limit 200`,
    [LATER],
  );
  const domain = senderDomain(e.from);
  const isAts = ATS_SENDER_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
  const text = `${e.subject}\n${e.bodyText.slice(0, 4000)}`.toLowerCase();
  const scored = rows
    .map((r) => {
      let s = 0;
      if (r.company_domain && (domain === r.company_domain || domain.endsWith(`.${r.company_domain}`))) s += 3;
      if (text.includes(r.company_name.toLowerCase())) s += 2;
      const titleCore = r.title
        .toLowerCase()
        .split(/[,(–-]/)[0]!
        .trim();
      if (titleCore.length > 3 && text.includes(titleCore)) s += 2;
      if (isAts) s += 1;
      if (r.submitted_at && e.receivedAt < new Date(r.submitted_at.getTime() - 5 * 60_000)) s -= 5;
      return { id: r.id, s };
    })
    .filter((x) => x.s >= 4)
    .sort((a, b) => b.s - a.s);
  if (!scored.length || (scored.length > 1 && scored[0]!.s === scored[1]!.s)) return null;
  return getApplication(scored[0]!.id);
}

addEntityLinker(async (email) => {
  const app = await matchApplicationForEmail(email);
  return app ? { kind: "application", id: app.id } : null;
});

async function appFromLink(link: { kind: string; id: string } | null): Promise<Application | null> {
  if (!link) return null;
  if (link.kind === "application") return getApplication(link.id);
  if (link.kind === "posting") {
    const [a] = await getDb().select().from(applications).where(eq(applications.postingId, link.id)).limit(1);
    return a ?? null;
  }
  return null;
}

/** Ladder step 2 (SPEC §10.4): the ATS confirmation email confirms the application. */
onTriaged("application_confirmation", async (email, _c, link) => {
  const app = await appFromLink(link);
  if (app?.status === "submitted") {
    await setApplicationStatus(app.id, "confirmed", {
      set: {
        confirmedAt: new Date(),
        confirmation: { ...(app.confirmation ?? {}), level: "email", gmailId: email.gmailId, subject: email.subject },
      },
      data: { via: "email", gmailId: email.gmailId },
    });
  }
});

onTriaged("rejection", async (email, _c, link) => {
  const app = await appFromLink(link);
  if (app && ["submitted", "confirmed", "responded", "interviewing"].includes(app.status)) {
    await setApplicationStatus(app.id, "rejected", { data: { via: "email", gmailId: email.gmailId } });
  }
});

onTriaged(["interview_invite", "assessment"], async (email, c, link) => {
  const app = await appFromLink(link);
  if (!app) return;
  const to = c.category === "interview_invite" ? "interviewing" : "responded";
  if (["submitted", "confirmed", "responded"].includes(app.status) && app.status !== to) {
    await setApplicationStatus(app.id, to, { data: { via: "email", gmailId: email.gmailId, times: c.interviewTimes } });
  }
});

/**
 * `application.verify` (SPEC §10.4). email: look for the confirmation (rechecked until 24 h); portal: account-based
 * ATSs get a status-page check in the browser; human (48 h): ask the candidate. Never resubmits on doubt.
 */
export async function verifyApplication(data: {
  applicationId: string;
  step: "email" | "portal" | "human";
  humanTaskAnswer?: unknown;
}) {
  const app = await getApplication(data.applicationId);
  if (!app) return { status: "gone" };
  if (app.status !== "submitted") return { status: "done", appStatus: app.status };
  const [posting] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1);
  if (data.humanTaskAnswer !== undefined) {
    const v = (data.humanTaskAnswer as { value?: unknown })?.value;
    if (v === "confirmed") {
      await setApplicationStatus(app.id, "confirmed", {
        set: { confirmedAt: new Date(), confirmation: { ...(app.confirmation ?? {}), level: "human" } },
        data: { via: "human" },
      });
      return { status: "confirmed" };
    }
    if (v === "not_submitted") {
      await setApplicationStatus(app.id, "needs_human", {
        data: { reason: "the candidate says it did not go through" },
      });
      return { status: "needs_human" };
    }
    return { status: "unsure" };
  }
  if (data.step === "email") {
    const since = app.submittedAt ?? app.updatedAt;
    const { rows } = await getPool().query<{ gmail_id: string; subject: string }>(
      `select gmail_id, subject from emails where classification = 'application_confirmation' and received_at >= $1
          and (entity_ref->>'id' = $2 or entity_ref->>'id' = $3) limit 1`,
      [new Date(since.getTime() - 5 * 60_000), app.id, app.postingId],
    );
    if (rows[0]) {
      await setApplicationStatus(app.id, "confirmed", {
        set: {
          confirmedAt: new Date(),
          confirmation: { ...(app.confirmation ?? {}), level: "email", gmailId: rows[0].gmail_id },
        },
        data: { via: "email" },
      });
      return { status: "confirmed" };
    }
    const age = Date.now() - since.getTime();
    if (age < 24 * 3600_000)
      await enqueue(
        "application.verify",
        { applicationId: app.id, step: "email" },
        { startAfter: 6 * 3600, singletonKey: `verify-email:${app.id}:${Math.floor(age / 21_600_000)}` },
      );
    else if (posting?.atsType === "workday")
      await enqueue("browser", { task: "portal.check", applicationId: app.id }, { singletonKey: `portal:${app.id}` });
    return { status: "waiting" };
  }
  if (data.step === "human") {
    await openHumanTask({
      kind: "verify",
      prompt: `Did your application to ${posting?.companyName ?? "the company"} (${posting?.title ?? ""}) go through? No confirmation email arrived in 48 hours.`,
      widget: {
        type: "single_select",
        options: [
          { value: "confirmed", label: "Yes, I see it in the portal or my email" },
          { value: "not_submitted", label: "No, it didn't go through" },
          { value: "unsure", label: "Not sure" },
        ],
      },
      entityRef: { kind: "application", id: app.id },
      blockingJob: { queue: "application.verify", data: { applicationId: app.id, step: "human" } },
      expiresInMinutes: 7 * 24 * 60,
      priority: "normal",
    });
    await addApplicationEvent(app.id, "verify_human", {});
    return { status: "asked" };
  }
  return { status: "noop" };
}
