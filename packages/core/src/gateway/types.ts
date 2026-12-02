import type { ActionType, Channel, ChannelMode } from "../channels";
import type { Breaker, Caps } from "../settings";
import type { TimeWindow } from "../time";

export interface EntityRef {
  kind: string;
  id: string;
}

export interface ActionMeta {
  companyId?: string;
  /** Lower-cased recipient email domain, for per-domain email caps. */
  recipientDomain?: string;
  /** IANA timezone of the recipient, for business-hours windows. */
  recipientTz?: string;
  /** Outreach thread id, for follow-up limits. */
  threadId?: string;
  /** Estimated or quoted cost of a paid call (Monid). */
  estimatedCostUsd?: number;
  /** Caller-computed autopilot eligibility (SPEC §6.4). Without it, autopilot still requires approval. */
  autopilotEligible?: boolean;
  /** Breaker group for account-bound channels, e.g. "linkedin". */
  site?: string;
  /**
   * A read of the owner's own LinkedIn profile (the profile questionnaire): the owner's normal activity at any hour,
   * so it is not held to the `linkedin_read` window. Caps and the breaker still apply.
   */
  ownProfile?: boolean;
  [k: string]: unknown;
}

export interface ActionOutcome<R = unknown> {
  result?: R;
  costUsd?: number;
  externalId?: string;
  evidenceArtifactIds?: string[];
}

export interface ActionRequest<R = unknown> {
  type: ActionType;
  idempotencyKey: string;
  target: EntityRef;
  approvalId?: string | null;
  meta?: ActionMeta;
  /** Force dry-run for this call (e.g. a run replayed in dry-run). Can only add safety, never remove it. */
  forceDryRun?: boolean;
  /** Performs the irreversible step. Never called in dry-run. */
  perform: () => Promise<ActionOutcome<R>>;
  /** Everything except the irreversible step; used in dry-run. Defaults to a no-op. */
  simulate?: () => Promise<ActionOutcome<R>>;
}

export type BlockReason =
  | "paused"
  | "circuit_open"
  | "channel_off"
  | "draft_only"
  | "approval_required"
  | "approval_invalid"
  | "cap_daily"
  | "cap_weekly"
  | "cap_company"
  | "cap_domain"
  | "cap_thread"
  | "cap_budget"
  | "cap_per_call"
  | "pacing"
  | "quiet_hours"
  | "uncertain_previous_attempt";

export type GatewayResult<R = unknown> =
  | { status: "performed"; dryRun: boolean; actionLogId: string; outcome: ActionOutcome<R> }
  | { status: "duplicate"; actionLogId: string; dryRun: boolean }
  | { status: "blocked"; reason: BlockReason; detail: string; retryAt?: Date; actionLogId: string }
  | { status: "failed"; actionLogId: string; error: string; uncertain: boolean };

/** Thrown by perform() when the side effect may have happened (e.g. timeout after clicking submit). */
export class UncertainOutcomeError extends Error {
  readonly uncertain = true;
}

export interface GatewayPolicy {
  globalPause: boolean;
  channelModes: Record<Channel, ChannelMode>;
  dryRunEnv: boolean;
  dryRunChannels: Record<Channel, boolean>;
  caps: Caps;
  windows: Record<Channel, TimeWindow>;
  breakers: Record<string, Breaker>;
}

export interface ApprovalRecord {
  id: string;
  status: string;
  entityRef: EntityRef | null;
  expiresAt: Date | null;
}

export interface CountQuery {
  types: ActionType[];
  since: Date;
  dryRun: boolean;
  companyId?: string;
  recipientDomain?: string;
  threadId?: string;
}

export interface ActionLogRow {
  id: string;
  actionType: ActionType;
  channel: Channel;
  targetRef: EntityRef;
  idempotencyKey: string | null;
  requestedKey: string;
  status: "in_progress" | "performed" | "blocked" | "failed" | "failed_uncertain";
  blockedReason: string | null;
  dryRun: boolean;
  costUsd: number;
  approvalId: string | null;
  meta: ActionMeta;
  evidenceArtifactIds: string[];
  externalId: string | null;
  error: string | null;
  at: Date;
}

export interface GatewayStore {
  loadPolicy(): Promise<GatewayPolicy>;
  getApproval(id: string): Promise<ApprovalRecord | null>;
  countActions(q: CountQuery): Promise<number>;
  sumCost(q: CountQuery): Promise<number>;
  lastActionAt(q: Omit<CountQuery, "since">): Promise<Date | null>;
  findByKey(key: string): Promise<ActionLogRow | null>;
  /** Inserts an in_progress row holding the idempotency key. Returns null if the key is already held. */
  claim(row: ActionLogRow): Promise<ActionLogRow | null>;
  update(id: string, patch: Partial<ActionLogRow>): Promise<void>;
  insert(row: ActionLogRow): Promise<void>;
}
