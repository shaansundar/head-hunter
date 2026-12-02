"use client";

import type { Widget, WidgetAnswer } from "@hh/core";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { WidgetInput } from "@/components/widgets";
import { REASON_CHIPS } from "@/lib/constants";
import { cn, fmtAgo } from "@/lib/utils";

export interface InboxApproval {
  id: string;
  kind: string;
  title: string;
  tier: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface InboxTask {
  id: string;
  kind: string;
  prompt: string;
  widget: Widget | null;
  createdAt: string;
}

function ApprovalBody({
  a,
  editing,
  setText,
  text,
}: {
  a: InboxApproval;
  editing: boolean;
  text: string;
  setText: (t: string) => void;
}) {
  const p = a.payload as Record<string, any>;
  if (a.kind === "track") {
    const h = p.hypothesis ?? {};
    return (
      <div className="space-y-1 text-sm">
        <p>{h.whyFit ?? p.reason ?? ""}</p>
        {h.gaps?.length ? (
          <p className="text-xs text-zinc-500">Gaps: {h.gaps.map((g: { skill: string }) => g.skill).join(", ")}</p>
        ) : null}
      </div>
    );
  }
  if (a.kind === "application") {
    return (
      <div className="space-y-1 text-sm">
        <p>
          {p.company} · {p.title} {p.score ? <Badge tone={a.tier === "A" ? "good" : "info"}>{p.score}</Badge> : null}
        </p>
        {p.why ? <p className="text-xs text-zinc-600">{p.why}</p> : null}
        <div className="flex gap-3 text-xs">
          {p.pdfArtifactId ? (
            <a className="underline" href={`/api/artifacts/${p.pdfArtifactId}`} target="_blank" rel="noreferrer">
              Tailored resume (PDF)
            </a>
          ) : null}
          {p.letterPdfArtifactId ? (
            <a className="underline" href={`/api/artifacts/${p.letterPdfArtifactId}`} target="_blank" rel="noreferrer">
              Cover letter
            </a>
          ) : null}
          {p.postingId ? (
            <a className="underline" href={`/jobs/${p.postingId}`}>
              Job and diff
            </a>
          ) : null}
        </div>
        {Array.isArray(p.answers) && p.answers.length ? (
          <p className="text-xs text-zinc-500">{p.answers.length} form answers prepared</p>
        ) : null}
      </div>
    );
  }
  if (a.kind === "outreach") {
    return (
      <div className="space-y-1 text-sm">
        <p className="text-xs text-zinc-500">
          {p.channel} · to {p.contactName} ({p.contactTitle}) · step {p.step}
        </p>
        {p.subject ? <p className="font-medium">{p.subject}</p> : null}
        {editing ? (
          <Textarea
            autoFocus
            className="h-40 text-sm"
            value={text}
            onChange={(e) => setText(e.target.value)}
            data-testid="edit-text"
          />
        ) : (
          <p className="whitespace-pre-wrap text-zinc-700">{p.body}</p>
        )}
      </div>
    );
  }
  return <p className="text-sm text-zinc-600">{String(p.summary ?? p.reason ?? "")}</p>;
}

/** Approvals and tasks with keyboard shortcuts: j/k move, a approve, r reject (reason chips), e edit. */
export function InboxList({ approvals, tasks }: { approvals: InboxApproval[]; tasks: InboxTask[] }) {
  const router = useRouter();
  const [sel, setSel] = React.useState(0);
  const [chips, setChips] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [text, setText] = React.useState("");
  const items = approvals;

  const decide = React.useCallback(
    async (a: InboxApproval, status: "approved" | "rejected", extra: Record<string, unknown> = {}) => {
      const res = await fetch(`/api/approvals/${a.id}`, { method: "POST", body: JSON.stringify({ status, ...extra }) });
      if (!res.ok) return toast.error(await res.text());
      toast.success(`${status === "approved" ? "Approved" : "Rejected"}: ${a.title}`);
      setChips(null);
      setEditing(null);
      router.refresh();
    },
    [router],
  );

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
      const a = items[sel];
      if (e.key === "j") setSel((s) => Math.min(items.length - 1, s + 1));
      else if (e.key === "k") setSel((s) => Math.max(0, s - 1));
      else if (a && e.key === "a") void decide(a, "approved");
      else if (a && e.key === "r") setChips(a.id);
      else if (a && e.key === "e" && a.kind === "outreach") {
        setEditing(a.id);
        setText(String((a.payload as { body?: string }).body ?? ""));
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, sel, decide]);

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Approvals ({approvals.length})</h2>
          <div className="flex items-center gap-2 text-xs text-zinc-500">
            <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>a</kbd> approve · <kbd>r</kbd> reject · <kbd>e</kbd> edit
            {approvals.some((a) => a.kind === "application" && a.tier === "A") ? (
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  const res = await fetch("/api/approvals/bulk", {
                    method: "POST",
                    body: JSON.stringify({ tier: "A" }),
                  });
                  const j = (await res.json()) as { approved: number };
                  toast.success(`Approved ${j.approved} tier-A applications`);
                  router.refresh();
                }}
              >
                Approve all tier A
              </Button>
            ) : null}
          </div>
        </div>
        {approvals.length === 0 ? <p className="text-sm text-zinc-500">Nothing waiting for you.</p> : null}
        <div className="space-y-2">
          {approvals.map((a, i) => (
            <div
              key={a.id}
              onClick={() => setSel(i)}
              className={cn(
                "rounded-md border bg-white px-3 py-2",
                i === sel ? "border-zinc-900 ring-1 ring-zinc-900" : "border-zinc-200",
              )}
              data-testid="approval-card"
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge>{a.kind}</Badge>
                  {a.tier ? <Badge tone={a.tier === "A" ? "good" : "info"}>tier {a.tier}</Badge> : null}
                  <span className="text-sm font-medium">{a.title}</span>
                </div>
                <span className="text-xs text-zinc-400">{fmtAgo(a.createdAt)}</span>
              </div>
              <ApprovalBody a={a} editing={editing === a.id} text={text} setText={setText} />
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {chips === a.id ? (
                  REASON_CHIPS.map((c) => (
                    <button
                      key={c}
                      className="rounded border border-zinc-300 px-1.5 py-0.5 text-[11px] hover:bg-zinc-100"
                      onClick={() => decide(a, "rejected", { reasonChip: c })}
                    >
                      {c}
                    </button>
                  ))
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="success"
                      onClick={() => decide(a, "approved", editing === a.id ? { edits: { text } } : {})}
                      data-testid="approve"
                    >
                      {editing === a.id ? "Approve with edit" : "Approve"}
                    </Button>
                    {a.kind === "outreach" && editing !== a.id ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setEditing(a.id);
                          setText(String((a.payload as { body?: string }).body ?? ""));
                        }}
                      >
                        Edit
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setChips(a.id)} data-testid="reject">
                      Reject
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Questions and tasks ({tasks.length})</h2>
        {tasks.length === 0 ? <p className="text-sm text-zinc-500">No open tasks.</p> : null}
        <div className="space-y-2">
          {tasks.map((t) => (
            <div key={t.id} className="rounded-md border border-zinc-200 bg-white px-3 py-2" data-testid="task-card">
              <div className="mb-1 flex items-center gap-2">
                <Badge tone="warn">{t.kind}</Badge>
                <span className="text-sm">{t.prompt}</span>
              </div>
              {t.kind === "captcha" || t.kind === "login" || t.kind === "checkpoint" ? (
                <p className="text-xs text-zinc-500">
                  Finish this in the Headhunter Chrome window on the Mac, then mark it done.
                </p>
              ) : null}
              <WidgetInput
                widget={t.widget ?? { type: "short_text" }}
                onSubmit={async (answer: WidgetAnswer) => {
                  const res = await fetch(`/api/tasks/${t.id}`, { method: "POST", body: JSON.stringify({ answer }) });
                  if (!res.ok) {
                    toast.error(await res.text());
                    return;
                  }
                  toast.success("Answered");
                  router.refresh();
                }}
              />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
