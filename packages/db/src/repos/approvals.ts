import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { approvals } from "../schema";
import { notify } from "./notifications";
import { recordEvent } from "./timeline";

export type Approval = typeof approvals.$inferSelect;
export type ApprovalKind = "track" | "application" | "outreach" | "autopilot" | "supervisor" | "account" | "template";
export type DecisionVia = "dashboard" | "telegram" | "autopilot" | "cli" | "system";

/** Creates an approval with a frozen payload snapshot (SPEC §6.4). */
export async function createApproval(args: {
  kind: ApprovalKind;
  title: string;
  entityRef: { kind: string; id: string } | null;
  payload: Record<string, unknown>;
  tier?: string | null;
  expiresInHours?: number;
  /** Dashboard + Telegram card (default on). Pass false for approvals created only for audit. */
  notify?: { body?: string; attachments?: string[]; link?: string; priority?: "low" | "normal" | "high" } | false;
}): Promise<Approval> {
  const [row] = await getDb()
    .insert(approvals)
    .values({
      kind: args.kind,
      title: args.title,
      entityRef: args.entityRef,
      payload: structuredClone(args.payload),
      tier: args.tier ?? null,
      expiresAt: args.expiresInHours ? new Date(Date.now() + args.expiresInHours * 3_600_000) : null,
    })
    .returning();
  await recordEvent({
    entity: { kind: "approval", id: row!.id },
    type: "created",
    to: "pending",
    data: { kind: args.kind },
  });
  await publish({ type: "approval.created", id: row!.id, kind: args.kind });
  if (args.notify !== false) {
    await notify({
      kind: "approval",
      title: args.title,
      body: args.notify?.body ?? String(args.payload.summary ?? args.payload.reason ?? ""),
      approvalId: row!.id,
      attachments: args.notify?.attachments,
      link: args.notify?.link,
      priority: args.notify?.priority ?? "normal",
    });
  }
  return row!;
}

export async function getApproval(id: string): Promise<Approval | null> {
  const [a] = await getDb().select().from(approvals).where(eq(approvals.id, id)).limit(1);
  return a ?? null;
}

export class ApprovalStateError extends Error {}

/**
 * Decides a pending approval. `edits` captures what the user changed (the frozen payload is never mutated).
 * Returns the updated row; throws if it was already decided or expired.
 */
export async function decideApproval(
  id: string,
  decision: {
    status: "approved" | "rejected" | "skipped";
    via: DecisionVia;
    reason?: string | null;
    reasonChip?: string | null;
    edits?: unknown;
  },
): Promise<Approval> {
  const a = await getApproval(id);
  if (!a) throw new ApprovalStateError(`approval ${id} not found`);
  if (a.status !== "pending") throw new ApprovalStateError(`approval is already ${a.status}`);
  if (a.expiresAt && a.expiresAt.getTime() < Date.now()) {
    await getDb().update(approvals).set({ status: "expired" }).where(eq(approvals.id, id));
    throw new ApprovalStateError("approval has expired");
  }
  const [row] = await getDb()
    .update(approvals)
    .set({
      status: decision.status,
      decidedVia: decision.via,
      decidedAt: new Date(),
      reason: decision.reason ?? null,
      reasonChip: decision.reasonChip ?? null,
      edits: (decision.edits ?? null) as object | null,
    })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
    .returning();
  if (!row) throw new ApprovalStateError("approval was decided concurrently");
  await recordEvent({
    entity: { kind: "approval", id },
    type: "decided",
    from: "pending",
    to: decision.status,
    data: { via: decision.via, reasonChip: decision.reasonChip ?? null },
  });
  await publish({ type: "approval.decided", id, kind: row.kind, status: decision.status, via: decision.via });
  return row;
}

export async function listApprovals(
  q: { status?: string[]; kind?: string[]; limit?: number } = {},
): Promise<Approval[]> {
  return getDb()
    .select()
    .from(approvals)
    .where(
      and(
        q.status?.length ? inArray(approvals.status, q.status) : undefined,
        q.kind?.length ? inArray(approvals.kind, q.kind) : undefined,
      ),
    )
    .orderBy(desc(approvals.createdAt))
    .limit(q.limit ?? 200);
}

export async function expireApprovals(now = new Date()): Promise<number> {
  const rows = await getDb()
    .update(approvals)
    .set({ status: "expired" })
    .where(and(eq(approvals.status, "pending"), lt(approvals.expiresAt, now)))
    .returning({ id: approvals.id });
  for (const r of rows) await publish({ type: "approval.decided", id: r.id, status: "expired" });
  return rows.length;
}

/**
 * The one decision path for every surface (dashboard, Telegram, CLI): record the decision, then let the worker
 * carry out its effects (`approval.apply`).
 */
export async function decideAndApply(id: string, decision: Parameters<typeof decideApproval>[1]): Promise<Approval> {
  const row = await decideApproval(id, decision);
  const { enqueue } = await import("../queue");
  await enqueue("approval.apply", { approvalId: id }, { singletonKey: `apply:${id}` });
  return row;
}
