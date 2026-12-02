/**
 * Explicit transition tables (SPEC §6.3). Every transition is validated here and recorded as a timeline event
 * by the caller.
 */
export type TransitionTable<S extends string> = Readonly<Record<S, readonly S[]>>;

export class InvalidTransitionError extends Error {
  constructor(
    readonly machine: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`${machine}: invalid transition ${from} → ${to}`);
  }
}

export function makeMachine<S extends string>(name: string, table: TransitionTable<S>) {
  return {
    name,
    states: Object.keys(table) as S[],
    can(from: S, to: S): boolean {
      return table[from]?.includes(to) ?? false;
    },
    assert(from: S, to: S): void {
      if (!table[from]?.includes(to)) throw new InvalidTransitionError(name, from, to);
    },
    next(from: S): readonly S[] {
      return table[from] ?? [];
    },
  };
}

export const POSTING_STATES = [
  "discovered",
  "filtered_out",
  "eligible",
  "scored",
  "shortlisted",
  "archived",
  "closed",
] as const;
export type PostingState = (typeof POSTING_STATES)[number];
export const postingMachine = makeMachine<PostingState>("posting", {
  discovered: ["filtered_out", "eligible", "closed"],
  filtered_out: ["eligible", "closed"],
  eligible: ["scored", "filtered_out", "closed"],
  scored: ["shortlisted", "archived", "scored", "closed"],
  shortlisted: ["archived", "closed", "scored"],
  archived: ["shortlisted", "closed", "scored"],
  closed: [],
});

export const APPLICATION_STATES = [
  "draft",
  "packaging",
  "package_ready",
  "pending_approval",
  "approved",
  "queued",
  "in_progress",
  "needs_human",
  "failed",
  "abandoned",
  "submitted",
  "confirmed",
  "responded",
  "interviewing",
  "offer",
  "rejected",
  "ghosted",
  "withdrawn",
  "rejected_by_user",
] as const;
export type ApplicationState = (typeof APPLICATION_STATES)[number];
const CLOSING: ApplicationState[] = ["rejected", "ghosted", "withdrawn"];
export const applicationMachine = makeMachine<ApplicationState>("application", {
  draft: ["packaging", "withdrawn"],
  packaging: ["package_ready", "needs_human", "failed", "withdrawn"],
  package_ready: ["pending_approval", "withdrawn"],
  pending_approval: ["approved", "rejected_by_user", "packaging", "withdrawn"],
  // packaging: the owner asked for the package to be rebuilt before it is applied (ADR 011)
  approved: ["queued", "packaging", "withdrawn"],
  queued: ["in_progress", "withdrawn"],
  // queued again when the gateway defers the submit (caps, quiet hours) before anything was sent
  in_progress: ["submitted", "needs_human", "failed", "queued"],
  needs_human: ["queued", "packaging", "pending_approval", "abandoned", "submitted", "withdrawn"],
  failed: ["queued", "abandoned"],
  abandoned: ["queued"],
  submitted: ["confirmed", "responded", "interviewing", "needs_human", ...CLOSING],
  confirmed: ["responded", "interviewing", "offer", ...CLOSING],
  responded: ["interviewing", "offer", ...CLOSING],
  interviewing: ["offer", ...CLOSING],
  offer: ["withdrawn"],
  rejected: [],
  ghosted: ["responded", "interviewing", "rejected"],
  withdrawn: [],
  rejected_by_user: ["packaging"],
});

export const OUTREACH_STATES = [
  "draft",
  "pending_approval",
  "approved",
  "scheduled",
  "sent",
  "accepted",
  "replied",
  "no_reply",
  "followup_due",
  "closed",
  "cancelled",
  "rejected_by_user",
  "failed",
] as const;
export type OutreachState = (typeof OUTREACH_STATES)[number];
export const outreachMachine = makeMachine<OutreachState>("outreach", {
  draft: ["pending_approval", "cancelled"],
  pending_approval: ["approved", "rejected_by_user", "cancelled"],
  approved: ["scheduled", "cancelled"],
  scheduled: ["sent", "cancelled", "failed"],
  sent: ["accepted", "replied", "no_reply", "cancelled", "closed"],
  accepted: ["replied", "no_reply", "closed", "cancelled"],
  replied: ["closed"],
  no_reply: ["followup_due", "closed", "replied", "cancelled"],
  followup_due: ["closed", "cancelled", "replied"],
  closed: [],
  cancelled: [],
  rejected_by_user: [],
  failed: ["scheduled", "cancelled"],
});

export const HUMAN_TASK_STATES = ["open", "notified", "resolved", "expired"] as const;
export type HumanTaskState = (typeof HUMAN_TASK_STATES)[number];
export const humanTaskMachine = makeMachine<HumanTaskState>("human_task", {
  open: ["notified", "resolved", "expired"],
  notified: ["resolved", "expired"],
  resolved: [],
  expired: [],
});
