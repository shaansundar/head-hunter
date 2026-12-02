import { randomBytes } from "node:crypto";
import {
  captureEvidence,
  driveWizard,
  type Page,
  type PageActions,
  type ResolvedValue,
  type SnapshotElement,
  snapshot,
  type WizardResolver,
  type WizardResult,
} from "@hh/browser";
import type { ActionGateway, Answer } from "@hh/core";
import {
  type Application,
  addApplicationEvent,
  and,
  approvals,
  buildMasterProfile,
  createApproval,
  eq,
  getDb,
  type jobPostings,
  keyValueMap,
  listFacts,
} from "@hh/db";
import { type GmailApi, keychain, readOtpEmail } from "@hh/integrations";

type Posting = typeof jobPostings.$inferSelect;

export interface SecretStore {
  get(name: string): string | null;
  set(name: string, value: string): void;
}
export const keychainSecrets: SecretStore = { get: (n) => keychain.get(n), set: (n, v) => keychain.set(n, v) };

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const ym = (s: string | null | undefined) => (s ? `${s.slice(5, 7) || "01"}/${s.slice(0, 4)}` : null);

/**
 * Field resolver for wizards (Workday, Easy Apply, job-site questionnaires): profile and logistics by label, the
 * current role from experience facts (corrects resume-parse mistakes), EEO from logistics, consent boxes, package
 * answers by label, and the frozen files. Unknown fields resolve to null (asked or answered upstream).
 */
export async function buildResolver(app: Application): Promise<WizardResolver> {
  const kv = await keyValueMap("logistics");
  const profile = await buildMasterProfile();
  const facts = await listFacts({ kinds: ["experience"] });
  const current = facts
    .map((f) => f.body as { title: string; org: string; start?: string | null; end?: string | null })
    .sort((a, b) => String(b.start ?? "").localeCompare(String(a.start ?? "")))[0];
  const name = String(kv.full_name ?? profile.basics.name ?? "").trim();
  const [first, ...rest] = name.split(/\s+/);
  const loc = String(kv.current_location ?? profile.basics.location ?? "Bengaluru, Karnataka, India");
  const answers = (app.answers as Answer[]).filter((a) => a.status === "ready");
  const byLabel = new Map(answers.map((a) => [norm(a.label), a]));
  const rules: [RegExp, (e: SnapshotElement) => ResolvedValue][] = [
    [/given name|first name/, () => ({ kind: "text", value: first ?? "" })],
    [/family name|last name|surname/, () => ({ kind: "text", value: rest.join(" ") })],
    [/^(full |legal )?name\b/, () => ({ kind: "text", value: name })],
    [
      /e ?mail/,
      () =>
        (kv.email ?? profile.basics.email) ? { kind: "text", value: String(kv.email ?? profile.basics.email) } : null,
    ],
    [
      /phone|mobile/,
      () =>
        (kv.phone ?? profile.basics.phone) ? { kind: "text", value: String(kv.phone ?? profile.basics.phone) } : null,
    ],
    [/^city\b|current city|current location|^location\b/, () => ({ kind: "text", value: loc.split(",")[0]!.trim() })],
    [
      /how did you hear|source/,
      (e) => ({
        kind: "option",
        value:
          e.options?.find((o) => /company website|careers|website/i.test(o)) ??
          e.options?.find((o) => /linkedin/i.test(o)) ??
          "Company Website",
      }),
    ],
    [/job title|current title/, () => (current ? { kind: "text", value: current.title } : null)],
    [/^company\b|current company|employer/, () => (current ? { kind: "text", value: current.org } : null)],
    [/^from\b|start date/, () => (current?.start ? { kind: "text", value: ym(current.start)! } : null)],
    [/currently work here|current(ly)? (employed|role)/, () => ({ kind: "check", value: !!current && !current.end })],
    [
      /gender|sex\b/,
      (e) => ({
        kind: "option",
        value: e.options?.find((o) => /not wish|decline|prefer not/i.test(o)) ?? String(kv.eeo_gender ?? "Decline"),
      }),
    ],
    [
      /race|ethnic/,
      (e) => ({ kind: "option", value: e.options?.find((o) => /not wish|decline|prefer not/i.test(o)) ?? "Decline" }),
    ],
    [
      /veteran/,
      (e) => ({
        kind: "option",
        value: e.options?.find((o) => /not a protected veteran/i.test(o)) ?? String(kv.eeo_veteran ?? "Decline"),
      }),
    ],
    [
      /disabilit/,
      (e) => ({ kind: "option", value: e.options?.find((o) => /not wish|decline|prefer not/i.test(o)) ?? "Decline" }),
    ],
    [/(agree|consent|acknowledge|read).*(terms|privacy|policy|conditions)/, () => ({ kind: "check", value: true })],
    [
      /notice period/,
      () =>
        kv.notice_period_days !== undefined
          ? {
              kind: "text",
              value: Number(kv.notice_period_days) === 0 ? "Immediately" : `${kv.notice_period_days} days`,
            }
          : null,
    ],
    [
      /linkedin/,
      () => {
        const l = profile.basics.links.find((x) => /linkedin/i.test(x.url));
        return l ? { kind: "text", value: l.url } : null;
      },
    ],
  ];
  return async (e) => {
    const label = norm((e.role === "radio" ? (e.group ?? e.label) : e.label).replace(/[*✱]/g, ""));
    if (e.role === "file")
      return /cover/.test(label)
        ? app.letterCompilationId
          ? { kind: "file", file: "cover_letter" }
          : null
        : /resume|cv|upload/.test(label)
          ? { kind: "file", file: "resume" }
          : null;
    const known = byLabel.get(label);
    if (known && known.type !== "file") {
      const v = known.display ?? (Array.isArray(known.value) ? known.value.join(", ") : String(known.value ?? ""));
      if (e.role === "checkbox") return { kind: "check", value: /^(yes|true)$/i.test(v) };
      return { kind: e.role === "combobox" || e.role === "radio" ? "option" : "text", value: v };
    }
    for (const [re, f] of rules) if (re.test(label)) return f(e);
    return null;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Workday (SPEC §10.1): per-tenant account (approval required, never autopilot), OTP from Gmail, wizard.

export function workdayTenant(url: string): string {
  const h = new URL(url).hostname;
  return /myworkdayjobs|workday/.test(h)
    ? h.split(".")[0]!
    : `${h}${new URL(url).pathname.split("/").slice(0, 3).join("/")}`.replace(/[^a-z0-9]+/gi, "-");
}

export type FlowResult =
  | { status: "ready"; ref: string; corrections: string[] }
  | { status: "confirmed" }
  | { status: "needs_answers"; fields: SnapshotElement[] }
  | { status: "needs_human"; reason: string }
  | { status: "dry_run"; reason: string; evidence: string[] };

/** The account approval for a Workday tenant: existing (pending/approved) or created now. */
async function accountApproval(app: Application, posting: Posting, tenant: string, email: string) {
  const entity = `workday:${tenant}`;
  const [a] = await getDb()
    .select()
    .from(approvals)
    .where(and(eq(approvals.kind, "account"), eq(approvals.status, "approved")))
    .limit(50)
    .then((rows) => rows.filter((r) => (r.entityRef as { id?: string } | null)?.id === entity));
  if (a) return a;
  const pending = (
    await getDb()
      .select()
      .from(approvals)
      .where(and(eq(approvals.kind, "account"), eq(approvals.status, "pending")))
  ).find((r) => (r.entityRef as { id?: string } | null)?.id === entity);
  if (pending) return pending;
  return createApproval({
    kind: "account",
    title: `Create a candidate account on ${posting.companyName}'s Workday (${tenant})`,
    entityRef: { kind: "account", id: entity },
    payload: {
      site: "workday",
      tenant,
      email,
      applicationId: app.id,
      summary: `Needed to apply to ${posting.title}. The password is generated and stored in Keychain; email verification comes through Gmail.`,
    },
    expiresInHours: 72,
  });
}

export async function workdayFlow(args: {
  page: Page;
  actions: PageActions;
  app: Application;
  posting: Posting;
  files: { resume: string | null; cover_letter: string | null };
  gateway: ActionGateway;
  gmail: GmailApi | null;
  secrets: SecretStore;
}): Promise<FlowResult> {
  const { page, actions, app, posting } = args;
  await page.goto(posting.applyUrl!, { waitUntil: "domcontentloaded" });
  const tenant = workdayTenant(posting.applyUrl!);
  const secretName = `workday/${tenant}`;
  const kv = await keyValueMap("logistics");
  const email = String(kv.email ?? (await buildMasterProfile()).basics.email ?? "");
  const atAccount = async () => (await page.getByRole("heading", { name: /create account|sign in/i }).count()) > 0;
  if (await atAccount()) {
    const saved = args.secrets.get(secretName);
    if (saved) {
      const { email: e, password } = JSON.parse(saved) as { email: string; password: string };
      await page
        .getByRole("button", { name: /^sign in$/i })
        .first()
        .click();
      const s = await snapshot(page);
      const find = (re: RegExp) => s.elements.find((x) => re.test(x.label) && x.role === "textbox")!;
      await actions.fill(find(/email/i).ref, e);
      await actions.fill(find(/password/i).ref, password);
      await page.locator("#do-signin, button:has-text('Sign In')").last().click();
      await page.waitForTimeout(500);
    } else {
      const approval = await accountApproval(app, posting, tenant, email);
      if (approval.status !== "approved")
        return { status: "needs_human", reason: `waiting for approval to create a Workday account on ${tenant}` };
      const password = `Hh-${randomBytes(12).toString("base64url")}9!`;
      const r = await args.gateway.execute({
        type: "account.create",
        idempotencyKey: `account:workday:${tenant}`,
        target: { kind: "account", id: `workday:${tenant}` },
        approvalId: approval.id,
        meta: { site: `workday:${tenant}` },
        simulate: async () => {
          const shot = await captureEvidence(page, {
            label: "account creation (dry run)",
            meta: { applicationId: app.id },
          });
          return { evidenceArtifactIds: shot ? [shot] : [] };
        },
        perform: async () => {
          const since = new Date(Date.now() - 60_000);
          let s = await snapshot(page);
          const by = (re: RegExp, role = "textbox") => s.elements.find((x) => re.test(x.label) && x.role === role)!;
          await actions.fill(by(/email/i).ref, email);
          await actions.fill(by(/^password/i).ref, password);
          await actions.fill(by(/verify|confirm/i).ref, password);
          await actions.check(by(/agree|terms/i, "checkbox").ref, true);
          await actions.click(s.elements.find((x) => /create account/i.test(x.label) && x.role === "button")!.ref);
          await page.waitForTimeout(500);
          args.secrets.set(secretName, JSON.stringify({ email, password, createdAt: new Date().toISOString() }));
          if (!args.gmail) throw new Error("Gmail is not connected: cannot read the verification code");
          const otp = await readOtpEmail(args.gmail, {
            senderHint: "myworkday.com",
            since,
            timeoutMs: 120_000,
            pollMs: 2_000,
          });
          if (!otp?.code) throw new Error("no verification code arrived");
          s = await snapshot(page);
          await actions.fill(
            s.elements.find((x) => /verification code|code/i.test(x.label) && x.role === "textbox")!.ref,
            otp.code,
          );
          await actions.click(s.elements.find((x) => /^verify$/i.test(x.label.trim()))!.ref);
          await page.waitForTimeout(500);
          return { externalId: `workday:${tenant}` };
        },
      });
      if (r.status === "performed" && r.dryRun)
        return {
          status: "dry_run",
          reason: `account creation on ${tenant} simulated (dry run); the wizard needs the real account`,
          evidence: r.outcome.evidenceArtifactIds ?? [],
        };
      if (r.status === "duplicate") {
        // Created before: in dry-run that was a simulation; live, the password must be in Keychain.
        if (r.dryRun)
          return {
            status: "dry_run",
            reason: `account creation on ${tenant} was already simulated (dry run)`,
            evidence: [],
          };
        return {
          status: "needs_human",
          reason: `a Workday account on ${tenant} exists but its password is not in Keychain (${secretName}); sign in once with \`hh browser:login\``,
        };
      }
      if (r.status === "blocked")
        return { status: "needs_human", reason: `account creation blocked: ${r.reason} (${r.detail})` };
      if (r.status === "failed") return { status: "needs_human", reason: `account creation failed: ${r.error}` };
      await addApplicationEvent(app.id, "account_created", { tenant });
    }
  }
  const res = await driveWizard(page, actions, { resolve: await buildResolver(app), files: args.files });
  return wizardToFlow(res);
}

function wizardToFlow(res: WizardResult): FlowResult {
  if (res.status === "ready_to_submit") return { status: "ready", ref: res.ref, corrections: res.corrections };
  if (res.status === "confirmed") return { status: "confirmed" };
  if (res.status === "needs_answers") return { status: "needs_answers", fields: res.fields };
  if (res.status === "blocked")
    return {
      status: "needs_human",
      reason: res.detection.captcha
        ? `CAPTCHA (${res.detection.captcha})`
        : res.detection.loginWall
          ? "login required"
          : res.detection.checkpoint
            ? "security checkpoint"
            : "rate limited",
    };
  return { status: "needs_human", reason: res.reason };
}

// ---------------------------------------------------------------------------------------------------------------
// LinkedIn Easy Apply (modal wizard) and Indian job sites: open the job, start the in-site apply, drive the steps.

export async function easyApplyFlow(args: {
  page: Page;
  actions: PageActions;
  app: Application;
  posting: Posting;
  files: { resume: string | null; cover_letter: string | null };
}): Promise<FlowResult> {
  const { page, actions } = args;
  await page.goto(args.posting.applyUrl!, { waitUntil: "domcontentloaded" });
  const s = await snapshot(page);
  const start = s.elements.find(
    (e) => e.role === "button" && /easy apply|apply on company|start application/i.test(e.label),
  );
  if (!start)
    return { status: "needs_human", reason: "no Easy Apply button on the job page (external apply or closed)" };
  await actions.click(start.ref);
  await page.waitForTimeout(500);
  return wizardToFlow(await driveWizard(page, actions, { resolve: await buildResolver(args.app), files: args.files }));
}

/** Sites whose apply runs inside the site (logged-in session, human pacing). */
export const SITE_FLOWS: Record<string, "workday" | "easy_apply" | "agent"> = {
  workday: "workday",
  linkedin: "easy_apply",
  naukri: "agent",
  instahyre: "agent",
  cutshort: "agent",
};

/** Hints for the generic Applicant on sites without a deterministic flow. */
export const SITE_HINTS: Record<string, string> = {
  naukri:
    "Naukri: the Apply button may submit immediately with the saved profile (treat it as the final submit via submit_application). A chatbot questionnaire may follow: answer each question, then Save.",
  instahyre:
    "Instahyre: applying is one click ('Apply') from the job page with the saved profile; confirm the success toast.",
  cutshort: "Cutshort: 'Apply' opens a short form (notice period, CTC, a note). Fill it from the package and submit.",
  linkedin:
    "LinkedIn Easy Apply: the modal has steps (Contact info, Resume, Additional questions, Review). Use the uploaded resume; the last button is 'Submit application'.",
};
