import type { Widget } from "@hh/core";
import { listApprovals, listNotifications, openHumanTasks } from "@hh/db";
import { AutoRefresh } from "@/components/live";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { fmtAgo } from "@/lib/utils";
import { InboxList } from "./inbox-list";
import { MarkAllRead } from "./mark-read";

export const dynamic = "force-dynamic";

export default async function InboxPage() {
  const [approvals, tasks, notes] = await Promise.all([
    listApprovals({ status: ["pending"] }),
    openHumanTasks(),
    listNotifications({ limit: 40 }),
  ]);
  return (
    <div>
      <AutoRefresh
        types={["approval.created", "approval.decided", "human_task.created", "human_task.changed", "notification"]}
      />
      <PageHeader
        title="Inbox"
        description="Everything waiting for you: approvals, questions from agents, and tasks only a human can do."
      />
      <div className="grid grid-cols-[1fr_340px] gap-4">
        <InboxList
          approvals={approvals.map((a) => ({
            id: a.id,
            kind: a.kind,
            title: a.title,
            tier: a.tier,
            createdAt: a.createdAt.toISOString(),
            payload: a.payload,
          }))}
          tasks={tasks.map((t) => ({
            id: t.id,
            kind: t.kind,
            prompt: t.prompt,
            widget: (t.widget as Widget | null) ?? null,
            createdAt: t.createdAt.toISOString(),
          }))}
        />
        <Card>
          <CardHeader>
            <CardTitle>Notifications</CardTitle>
            <MarkAllRead />
          </CardHeader>
          <CardContent className="space-y-2">
            {notes.map((n) => (
              <div key={n.id} className={n.readAt ? "opacity-60" : ""} data-testid="notification">
                <div className="flex items-center justify-between text-xs">
                  <span className={n.priority === "high" ? "font-semibold text-amber-800" : "font-medium"}>
                    {n.title}
                  </span>
                  <span className="text-zinc-400">{fmtAgo(n.createdAt)}</span>
                </div>
                <p className="line-clamp-3 text-xs whitespace-pre-wrap text-zinc-500">
                  {String((n.payload as { body?: string }).body ?? "")}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
