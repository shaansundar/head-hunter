import { and, desc, eq, isNull } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { enqueue } from "../queue";
import { notifications } from "../schema";
import { getSetting } from "../settings-repo";

export type Notification = typeof notifications.$inferSelect;

export interface NotifyArgs {
  kind: "approval" | "human_task" | "alert" | "digest" | "reply" | "info";
  title: string;
  body?: string;
  priority?: "low" | "normal" | "high";
  approvalId?: string;
  humanTaskId?: string;
  link?: string;
  /** Artifact ids to attach on Telegram (e.g. the tailored resume PDF). */
  attachments?: string[];
}

/**
 * Every notification lands in the dashboard inbox; when Telegram is enabled it is also queued for the bot
 * (SPEC §14). Low-priority items stay dashboard-only.
 */
export async function notify(args: NotifyArgs): Promise<Notification> {
  const payload = {
    body: args.body ?? "",
    approvalId: args.approvalId ?? null,
    humanTaskId: args.humanTaskId ?? null,
    link: args.link ?? null,
    attachments: args.attachments ?? [],
  };
  const [row] = await getDb()
    .insert(notifications)
    .values({
      channel: "dashboard",
      kind: args.kind,
      title: args.title,
      payload,
      priority: args.priority ?? "normal",
      status: "delivered",
    })
    .returning();
  await publish({ type: "notification", id: row!.id, kind: args.kind, priority: args.priority ?? "normal" });
  const cfg = await getSetting("notifications");
  if (cfg.telegram && args.priority !== "low") {
    await enqueue("notify", { notificationId: row!.id, channel: "telegram" }, { singletonKey: `tg:${row!.id}` });
  }
  return row!;
}

export async function listNotifications(q: { unread?: boolean; limit?: number } = {}) {
  return getDb()
    .select()
    .from(notifications)
    .where(and(eq(notifications.channel, "dashboard"), q.unread ? isNull(notifications.readAt) : undefined))
    .orderBy(desc(notifications.createdAt))
    .limit(q.limit ?? 100);
}

export async function markRead(id: string) {
  await getDb().update(notifications).set({ readAt: new Date() }).where(eq(notifications.id, id));
}

export async function getNotification(id: string): Promise<Notification | null> {
  const [n] = await getDb().select().from(notifications).where(eq(notifications.id, id)).limit(1);
  return n ?? null;
}
