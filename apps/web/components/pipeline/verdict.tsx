"use client";

import { Check, RefreshCw, X } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { REASON_CHIPS } from "@/lib/constants";

/** Approve / skip with a reason chip, and "score now". */
export function VerdictButtons({
  matchId,
  verdict,
  compact,
}: {
  matchId: string;
  verdict: string | null;
  compact?: boolean;
}) {
  const router = useRouter();
  const [chips, setChips] = React.useState(false);
  async function post(body: Record<string, unknown>, ok: string) {
    const res = await fetch(`/api/matches/${matchId}`, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) return toast.error(await res.text());
    toast.success(ok);
    setChips(false);
    router.refresh();
  }
  if (chips) {
    return (
      <div className="flex flex-wrap gap-1" data-testid="reason-chips">
        {REASON_CHIPS.map((r) => (
          <button
            key={r}
            className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-[11px] hover:bg-zinc-100"
            onClick={() => post({ action: "verdict", verdict: "skip", reason: r }, `Skipped: ${r}`)}
          >
            {r}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <Button
        size="sm"
        variant={verdict === "approve" ? "success" : "outline"}
        onClick={() => post({ action: "verdict", verdict: "approve" }, "Approved")}
        data-testid="verdict-approve"
      >
        <Check size={12} /> {compact ? "" : "Approve"}
      </Button>
      <Button
        size="sm"
        variant={verdict === "skip" ? "danger" : "ghost"}
        onClick={() => setChips(true)}
        data-testid="verdict-skip"
      >
        <X size={12} /> {compact ? "" : "Skip"}
      </Button>
      {!compact ? (
        <Button size="sm" variant="ghost" onClick={() => post({ action: "score" }, "Scoring queued")}>
          <RefreshCw size={12} /> Score now
        </Button>
      ) : null}
    </div>
  );
}
