import {
  type ActionLogRow,
  type ApprovalRecord,
  type CountQuery,
  env,
  type GatewayPolicy,
  type GatewayStore,
} from "@hh/core";
import { and, eq, gte, inArray, max, sql, sum } from "drizzle-orm";
import { getDb } from "./client";
import { actionLog, approvals } from "./schema";
import { getAllSettings } from "./settings-repo";

function where(q: Omit<CountQuery, "since"> & { since?: Date }) {
  return and(
    inArray(actionLog.actionType, q.types),
    eq(actionLog.status, "performed"),
    eq(actionLog.dryRun, q.dryRun),
    q.since ? gte(actionLog.at, q.since) : undefined,
    q.companyId ? sql`${actionLog.meta}->>'companyId' = ${q.companyId}` : undefined,
    q.recipientDomain ? sql`${actionLog.meta}->>'recipientDomain' = ${q.recipientDomain}` : undefined,
    q.threadId ? sql`${actionLog.meta}->>'threadId' = ${q.threadId}` : undefined,
  );
}

function toRow(r: typeof actionLog.$inferSelect): ActionLogRow {
  return {
    id: r.id,
    actionType: r.actionType as ActionLogRow["actionType"],
    channel: r.channel as ActionLogRow["channel"],
    targetRef: r.targetRef,
    idempotencyKey: r.idempotencyKey,
    requestedKey: r.requestedKey,
    status: r.status as ActionLogRow["status"],
    blockedReason: r.blockedReason,
    dryRun: r.dryRun,
    costUsd: r.costUsd,
    approvalId: r.approvalId,
    meta: r.meta,
    evidenceArtifactIds: r.evidenceArtifactIds,
    externalId: r.externalId,
    error: r.error,
    at: r.at,
  };
}

/** Postgres implementation of the gateway's store; caps are computed from action_log. */
export class PgGatewayStore implements GatewayStore {
  async loadPolicy(): Promise<GatewayPolicy> {
    const s = await getAllSettings();
    return {
      globalPause: s.global_pause,
      channelModes: s.channel_modes,
      dryRunEnv: env().HH_DRY_RUN,
      dryRunChannels: s.dry_run_channels,
      caps: s.caps,
      windows: s.action_windows,
      breakers: s.breakers,
    };
  }

  async getApproval(id: string): Promise<ApprovalRecord | null> {
    const [a] = await getDb().select().from(approvals).where(eq(approvals.id, id)).limit(1);
    return a ? { id: a.id, status: a.status, entityRef: a.entityRef, expiresAt: a.expiresAt } : null;
  }

  async countActions(q: CountQuery): Promise<number> {
    const [r] = await getDb().select({ n: sql<number>`count(*)::int` }).from(actionLog).where(where(q));
    return r?.n ?? 0;
  }

  async sumCost(q: CountQuery): Promise<number> {
    const [r] = await getDb()
      .select({ s: sum(actionLog.costUsd) })
      .from(actionLog)
      .where(where(q));
    return Number(r?.s ?? 0);
  }

  async lastActionAt(q: Omit<CountQuery, "since">): Promise<Date | null> {
    const [r] = await getDb()
      .select({ m: max(actionLog.at) })
      .from(actionLog)
      .where(where(q));
    return r?.m ?? null;
  }

  async findByKey(key: string): Promise<ActionLogRow | null> {
    const [r] = await getDb().select().from(actionLog).where(eq(actionLog.idempotencyKey, key)).limit(1);
    return r ? toRow(r) : null;
  }

  async claim(row: ActionLogRow): Promise<ActionLogRow | null> {
    const inserted = await getDb()
      .insert(actionLog)
      .values({ ...row, targetRef: row.targetRef, meta: row.meta })
      .onConflictDoNothing({ target: actionLog.idempotencyKey })
      .returning();
    return inserted[0] ? toRow(inserted[0]) : null;
  }

  async update(id: string, patch: Partial<ActionLogRow>): Promise<void> {
    await getDb().update(actionLog).set(patch).where(eq(actionLog.id, id));
  }

  async insert(row: ActionLogRow): Promise<void> {
    await getDb().insert(actionLog).values(row);
  }
}
