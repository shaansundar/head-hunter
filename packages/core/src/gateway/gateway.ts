import { ACTION_CHANNEL, type ActionType, type Channel, NEVER_AUTOPILOT } from "../channels";
import { newId } from "../ids";
import {
  addDays,
  addMinutes,
  isWithinWindow,
  nextWindowStart,
  startOfDayIST,
  startOfMonthIST,
  startOfWeekIST,
} from "../time";
import {
  type ActionLogRow,
  type ActionRequest,
  type BlockReason,
  type GatewayPolicy,
  type GatewayResult,
  type GatewayStore,
  UncertainOutcomeError,
} from "./types";

type Check = { reason: BlockReason; detail: string; retryAt?: Date } | null;

export interface GatewayOptions {
  store: GatewayStore;
  now?: () => Date;
  onEvent?: (row: ActionLogRow) => void | Promise<void>;
}

/**
 * The single path for outward side effects (SPEC §3.2). Checks, in order: kill switch, channel mode,
 * approval, caps, quiet hours, idempotency, dry-run. Then performs and writes action_log.
 */
export class ActionGateway {
  private readonly store: GatewayStore;
  private readonly now: () => Date;
  private readonly onEvent?: GatewayOptions["onEvent"];

  constructor(opts: GatewayOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => new Date());
    this.onEvent = opts.onEvent;
  }

  /** Whether an action on this channel would be a dry run right now (callers plan around it, e.g. status changes). */
  async dryRunFor(channel: Channel): Promise<boolean> {
    return ActionGateway.isDryRun(await this.store.loadPolicy(), channel);
  }

  /** Effective dry-run for a channel: the env lock wins, then the per-channel switch. */
  static isDryRun(policy: GatewayPolicy, channel: Channel): boolean {
    return policy.dryRunEnv || policy.dryRunChannels[channel] !== false;
  }

  async execute<R>(req: ActionRequest<R>): Promise<GatewayResult<R>> {
    const channel = ACTION_CHANNEL[req.type];
    const policy = await this.store.loadPolicy();
    const now = this.now();
    const dryRun = req.forceDryRun === true || ActionGateway.isDryRun(policy, channel);
    const key = dryRun ? `dry:${req.idempotencyKey}` : req.idempotencyKey;

    const block = async (c: NonNullable<Check>): Promise<GatewayResult<R>> => {
      const row = this.row(req, channel, dryRun, now, { status: "blocked", blockedReason: c.reason, error: c.detail });
      await this.store.insert(row);
      await this.onEvent?.(row);
      return { status: "blocked", reason: c.reason, detail: c.detail, retryAt: c.retryAt, actionLogId: row.id };
    };

    // 1. kill switch and circuit breakers
    const kill = this.checkKill(policy, req, now);
    if (kill) return block(kill);
    // 2. channel mode
    const mode = this.checkMode(policy, channel, req);
    if (mode) return block(mode);
    // 3. approval
    const approval = await this.checkApproval(policy, channel, req, now);
    if (approval) return block(approval);
    // 4. caps (counted per dry-run flag so dry runs exercise caps without consuming real ones)
    const caps = await this.checkCaps(policy, req, dryRun, now);
    if (caps) return block(caps);
    // 5. quiet hours
    const quiet = this.checkWindow(policy, channel, req, now);
    if (quiet) return block(quiet);
    // 6. idempotency
    const existing = await this.store.findByKey(key);
    if (existing) {
      if (existing.status === "failed_uncertain") {
        return block({
          reason: "uncertain_previous_attempt",
          detail: `A previous attempt (${existing.id}) may have gone through; a human must check before retrying.`,
        });
      }
      return { status: "duplicate", actionLogId: existing.id, dryRun: existing.dryRun };
    }
    const claimed = await this.store.claim(this.row(req, channel, dryRun, now, { status: "in_progress", key }));
    if (!claimed) {
      const holder = await this.store.findByKey(key);
      return { status: "duplicate", actionLogId: holder?.id ?? "unknown", dryRun };
    }

    // 7. dry-run, then perform
    try {
      const outcome = dryRun ? ((await req.simulate?.()) ?? {}) : await req.perform();
      await this.store.update(claimed.id, {
        status: "performed",
        costUsd: outcome.costUsd ?? 0,
        externalId: outcome.externalId ?? null,
        evidenceArtifactIds: outcome.evidenceArtifactIds ?? [],
      });
      await this.onEvent?.({ ...claimed, status: "performed" });
      return { status: "performed", dryRun, actionLogId: claimed.id, outcome };
    } catch (err) {
      const uncertain = err instanceof UncertainOutcomeError;
      const message = err instanceof Error ? err.message : String(err);
      await this.store.update(claimed.id, {
        status: uncertain ? "failed_uncertain" : "failed",
        error: message,
        // A definite failure frees the key so a retry can run; an uncertain one keeps it held.
        idempotencyKey: uncertain ? key : `${key}#failed#${claimed.id}`,
      });
      await this.onEvent?.({ ...claimed, status: uncertain ? "failed_uncertain" : "failed", error: message });
      return { status: "failed", actionLogId: claimed.id, error: message, uncertain };
    }
  }

  private row(
    req: ActionRequest<unknown>,
    channel: Channel,
    dryRun: boolean,
    now: Date,
    extra: { status: ActionLogRow["status"]; blockedReason?: string; error?: string; key?: string },
  ): ActionLogRow {
    return {
      id: newId(),
      actionType: req.type,
      channel,
      targetRef: req.target,
      idempotencyKey: extra.key ?? null,
      requestedKey: req.idempotencyKey,
      status: extra.status,
      blockedReason: extra.blockedReason ?? null,
      dryRun,
      costUsd: 0,
      approvalId: req.approvalId ?? null,
      meta: req.meta ?? {},
      evidenceArtifactIds: [],
      externalId: null,
      error: extra.error ?? null,
      at: now,
    };
  }

  private checkKill(policy: GatewayPolicy, req: ActionRequest<unknown>, now: Date): Check {
    if (policy.globalPause) return { reason: "paused", detail: "Global pause (kill switch) is on." };
    const site = req.meta?.site ?? (req.type.startsWith("linkedin.") ? "linkedin" : undefined);
    if (site) {
      const b = policy.breakers[site];
      if (b?.tripped) {
        const until = b.until ? new Date(b.until) : null;
        const expired = until !== null && until.getTime() <= now.getTime();
        if (!(expired && b.acknowledged)) {
          return {
            reason: "circuit_open",
            detail: `Circuit breaker for ${site} is open (${b.reason ?? "tripped"}).${
              b.acknowledged ? "" : " The owner must acknowledge it."
            }`,
            retryAt: until && !expired ? until : undefined,
          };
        }
      }
    }
    return null;
  }

  private checkMode(policy: GatewayPolicy, channel: Channel, _req: ActionRequest<unknown>): Check {
    const mode = policy.channelModes[channel] ?? "approve";
    if (mode === "off") return { reason: "channel_off", detail: `Channel ${channel} is off.` };
    if (mode === "draft") return { reason: "draft_only", detail: `Channel ${channel} is in draft mode.` };
    return null;
  }

  private async checkApproval(
    policy: GatewayPolicy,
    channel: Channel,
    req: ActionRequest<unknown>,
    now: Date,
  ): Promise<Check> {
    const mode = policy.channelModes[channel] ?? "approve";
    const autopilot = mode === "autopilot" && !NEVER_AUTOPILOT.has(channel);
    const needsApproval = !autopilot || (channelNeedsEligibility(channel) && req.meta?.autopilotEligible !== true);
    if (!needsApproval) return null;
    if (!req.approvalId) {
      return { reason: "approval_required", detail: `Channel ${channel} requires an approved approval.` };
    }
    const a = await this.store.getApproval(req.approvalId);
    if (!a) return { reason: "approval_invalid", detail: `Approval ${req.approvalId} not found.` };
    if (a.status !== "approved") return { reason: "approval_invalid", detail: `Approval is ${a.status}.` };
    if (a.expiresAt && a.expiresAt.getTime() < now.getTime()) {
      return { reason: "approval_invalid", detail: "Approval has expired." };
    }
    // An approval authorizes only the entity it was created for.
    if (a.entityRef && (a.entityRef.kind !== req.target.kind || a.entityRef.id !== req.target.id)) {
      return {
        reason: "approval_invalid",
        detail: `Approval is for ${a.entityRef.kind} ${a.entityRef.id}, not ${req.target.kind} ${req.target.id}.`,
      };
    }
    return null;
  }

  private async checkCaps(
    policy: GatewayPolicy,
    req: ActionRequest<unknown>,
    dryRun: boolean,
    now: Date,
  ): Promise<Check> {
    const caps = policy.caps;
    const day = startOfDayIST(now);
    const week = startOfWeekIST(now);
    const tomorrow = addDays(day, 1);
    const count = (
      types: ActionType[],
      since: Date,
      extra: Partial<Parameters<GatewayStore["countActions"]>[0]> = {},
    ) => this.store.countActions({ types, since, dryRun, ...extra });

    switch (req.type) {
      case "application.submit": {
        const t: ActionType[] = ["application.submit"];
        if ((await count(t, day)) >= caps.apply.daily)
          return {
            reason: "cap_daily",
            detail: `Daily application cap (${caps.apply.daily}) reached.`,
            retryAt: tomorrow,
          };
        if ((await count(t, week)) >= caps.apply.weekly)
          return {
            reason: "cap_weekly",
            detail: `Weekly application cap (${caps.apply.weekly}) reached.`,
            retryAt: addDays(week, 7),
          };
        if (req.meta?.companyId) {
          const n = await count(t, addDays(now, -30), { companyId: req.meta.companyId });
          if (n >= caps.apply.perCompany30d)
            return { reason: "cap_company", detail: `Already ${n} applications to this company in 30 days.` };
        }
        const last = await this.store.lastActionAt({ types: t, dryRun });
        if (last && caps.apply.minGapMinutes > 0) {
          const ready = addMinutes(last, caps.apply.minGapMinutes);
          if (ready.getTime() > now.getTime())
            return {
              reason: "pacing",
              detail: `Applications are spaced ${caps.apply.minGapMinutes} min apart.`,
              retryAt: ready,
            };
        }
        return null;
      }
      case "linkedin.invite": {
        const t: ActionType[] = ["linkedin.invite"];
        if ((await count(t, day)) >= caps.linkedin_invite.daily)
          return {
            reason: "cap_daily",
            detail: `Daily invite cap (${caps.linkedin_invite.daily}) reached.`,
            retryAt: tomorrow,
          };
        if ((await count(t, week)) >= caps.linkedin_invite.weekly)
          return {
            reason: "cap_weekly",
            detail: `Weekly invite cap (${caps.linkedin_invite.weekly}) reached.`,
            retryAt: addDays(week, 7),
          };
        return null;
      }
      case "linkedin.message":
        return (await count(["linkedin.message"], day)) >= caps.linkedin_dm.daily
          ? {
              reason: "cap_daily",
              detail: `Daily LinkedIn message cap (${caps.linkedin_dm.daily}) reached.`,
              retryAt: tomorrow,
            }
          : null;
      case "linkedin.profile_view":
        return (await count(["linkedin.profile_view"], day)) >= caps.linkedin_profile_view.daily
          ? { reason: "cap_daily", detail: `Daily profile-view cap reached.`, retryAt: tomorrow }
          : null;
      case "linkedin.search":
        return (await count(["linkedin.search"], day)) >= caps.linkedin_search.daily
          ? { reason: "cap_daily", detail: `Daily LinkedIn search cap reached.`, retryAt: tomorrow }
          : null;
      case "email.send_cold": {
        const t: ActionType[] = ["email.send_cold"];
        if ((await count(t, day)) >= caps.email_cold.daily)
          return {
            reason: "cap_daily",
            detail: `Daily cold-email cap (${caps.email_cold.daily}) reached.`,
            retryAt: tomorrow,
          };
        if (req.meta?.recipientDomain) {
          const n = await count(t, day, { recipientDomain: req.meta.recipientDomain });
          if (n >= caps.email_cold.perDomainDaily)
            return {
              reason: "cap_domain",
              detail: `Already ${n} cold emails to ${req.meta.recipientDomain} today.`,
              retryAt: tomorrow,
            };
        }
        return null;
      }
      case "email.send_followup": {
        const t: ActionType[] = ["email.send_followup"];
        if ((await count(t, day)) >= caps.email_followup.daily)
          return { reason: "cap_daily", detail: `Daily follow-up cap reached.`, retryAt: tomorrow };
        if (req.meta?.threadId) {
          const n = await count(t, new Date(0), { threadId: req.meta.threadId });
          if (n >= caps.email_followup.maxPerThread)
            return { reason: "cap_thread", detail: `This thread already had ${n} follow-ups.` };
        }
        return null;
      }
      case "monid.call": {
        const est = req.meta?.estimatedCostUsd ?? caps.monid.perCallUsd;
        if (est > caps.monid.perCallUsd)
          return {
            reason: "cap_per_call",
            detail: `Call costs $${est}, above the $${caps.monid.perCallUsd} per-call cap.`,
          };
        const spent = await this.store.sumCost({ types: ["monid.call"], since: startOfMonthIST(now), dryRun });
        if (spent + est > caps.monid.monthlyUsd)
          return {
            reason: "cap_budget",
            detail: `Monid budget: $${spent.toFixed(2)} of $${caps.monid.monthlyUsd} used this month.`,
          };
        return null;
      }
      default:
        return null;
    }
  }

  private checkWindow(policy: GatewayPolicy, channel: Channel, req: ActionRequest<unknown>, now: Date): Check {
    const base = policy.windows[channel];
    if (!base) return null;
    if (channel === "linkedin_read" && req.type === "linkedin.profile_view" && req.meta?.ownProfile) return null;
    const w = channel === "email_outreach" && req.meta?.recipientTz ? { ...base, tz: req.meta.recipientTz } : base;
    if (isWithinWindow(now, w)) return null;
    const next = nextWindowStart(now, w) ?? undefined;
    return { reason: "quiet_hours", detail: `Outside the allowed window for ${channel}.`, retryAt: next };
  }
}

/** Channels whose autopilot additionally depends on per-item eligibility computed by the caller. */
function channelNeedsEligibility(channel: Channel): boolean {
  return (
    channel === "apply" || channel === "linkedin_invite" || channel === "linkedin_dm" || channel === "email_outreach"
  );
}
