"use client";

import { Check, Pencil, X } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";

export interface FactView {
  id: string;
  ref: string;
  kind: string;
  subject: string;
  body: Record<string, unknown>;
  source: string;
  confidence: number;
  verified: boolean;
  provenance: Record<string, unknown>;
}

/** A confirm-facts card: accept, edit or reject, with provenance (SPEC §7.2). */
export function FactCard({ fact, compact }: { fact: FactView; compact?: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = React.useState(false);
  const [text, setText] = React.useState(JSON.stringify(fact.body, null, 2));
  const [busy, setBusy] = React.useState(false);

  async function act(action: string, body?: unknown) {
    setBusy(true);
    const res = await fetch(`/api/facts/${fact.id}`, { method: "POST", body: JSON.stringify({ action, body }) });
    setBusy(false);
    if (!res.ok) {
      toast.error(await res.text());
      return;
    }
    setEditing(false);
    router.refresh();
  }

  const quote = fact.provenance?.quote as string | undefined;
  return (
    <div className="rounded-md border border-zinc-200 bg-white px-3 py-2" data-testid="fact-card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs">
            <Badge>{fact.kind}</Badge>
            <span className="font-mono text-zinc-400">{fact.ref}</span>
            <span className="text-zinc-400">
              {fact.source} · {Math.round(fact.confidence * 100)}%
            </span>
            {fact.verified ? <Badge tone="good">verified</Badge> : <Badge tone="warn">unconfirmed</Badge>}
          </div>
          <div className="mt-1 text-sm text-zinc-900">{fact.subject}</div>
          {!compact && quote ? <div className="mt-0.5 text-xs text-zinc-500 italic">“{quote}”</div> : null}
        </div>
        <div className="flex shrink-0 gap-1">
          {!fact.verified ? (
            <Button size="sm" variant="success" disabled={busy} onClick={() => act("accept")} data-testid="fact-accept">
              <Check size={12} /> Accept
            </Button>
          ) : null}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing((e) => !e)}>
            <Pencil size={12} /> Edit
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("reject")} data-testid="fact-reject">
            <X size={12} />
          </Button>
        </div>
      </div>
      {editing ? (
        <div className="mt-2">
          <Textarea className="h-40 font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)} />
          <Button
            size="sm"
            className="mt-1"
            disabled={busy}
            onClick={() => {
              try {
                void act("edit", JSON.parse(text));
              } catch (e) {
                toast.error(`Invalid JSON: ${(e as Error).message}`);
              }
            }}
          >
            Save edit
          </Button>
        </div>
      ) : null}
    </div>
  );
}
