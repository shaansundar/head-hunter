"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface Search {
  titles: string[];
  keywords: string[];
  exclude: string[];
  seniorityTerms: string[];
}

/**
 * Asks the Strategist for proposals (no tracks yet) or a review (tracks exist). Disabled while it's working: one run
 * at a time (ADR 008).
 */
export function ProposeButton({ busySince, review }: { busySince: string | null; review: boolean }) {
  const router = useRouter();
  const [sent, setSent] = React.useState(false);
  // Once the server reports the run, its state governs the button.
  React.useEffect(() => {
    if (busySince) setSent(false);
  }, [busySince]);
  const busy = !!busySince || sent;
  return (
    <Button
      data-testid="propose-tracks"
      disabled={busy}
      title={review ? "Reviews your tracks: keep, tune or retire, and adds a role only if none covers it" : undefined}
      onClick={async () => {
        setSent(true);
        const res = await fetch("/api/tracks", { method: "POST" });
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        if (res.ok)
          toast.success(
            review
              ? "The Career Strategist is reviewing your tracks."
              : "The Career Strategist is working on proposals.",
          );
        else toast.error(j?.error ?? "Couldn't start the Career Strategist.");
        router.refresh();
      }}
    >
      {busy ? (
        <>
          <Loader2 size={12} className="animate-spin" /> Strategist working…
        </>
      ) : review ? (
        "Review tracks"
      ) : (
        "Propose tracks"
      )}
    </Button>
  );
}

const FIELDS: (keyof Search)[] = ["titles", "keywords", "exclude", "seniorityTerms"];

export function TrackActions({ id, status, search }: { id: string; status: string; search: Search }) {
  const router = useRouter();
  const [s, setS] = React.useState<Record<keyof Search, string>>(
    Object.fromEntries(FIELDS.map((k) => [k, (search[k] ?? []).join(", ")])) as Record<keyof Search, string>,
  );
  const parsed = (): Search =>
    Object.fromEntries(
      FIELDS.map((k) => [
        k,
        s[k]
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ]),
    ) as unknown as Search;
  async function act(body: Record<string, unknown>, ok: string) {
    const res = await fetch(`/api/tracks/${id}`, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) return toast.error(await res.text());
    toast.success(ok);
    router.refresh();
  }
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        {FIELDS.map((k) => (
          <label key={k} className="text-xs text-zinc-600">
            {k}
            <Input value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value })} className="mt-0.5 text-xs" />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {status === "proposed" ? (
          <>
            <Button
              size="sm"
              variant="success"
              data-testid="track-approve"
              onClick={() => act({ action: "approve", search: parsed() }, "Track approved: forking its master resume")}
            >
              Approve
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="track-reject"
              onClick={() => act({ action: "reject" }, "Track rejected")}
            >
              Reject
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => act({ action: "search", search: parsed() }, "Search updated")}
          >
            Save search
          </Button>
        )}
        {status === "active" ? (
          <Button size="sm" variant="ghost" onClick={() => act({ action: "pause" }, "Paused")}>
            Pause
          </Button>
        ) : null}
        {status === "paused" ? (
          <Button size="sm" variant="ghost" onClick={() => act({ action: "resume" }, "Resumed")}>
            Resume
          </Button>
        ) : null}
        {status === "active" || status === "paused" ? (
          <Button size="sm" variant="ghost" onClick={() => act({ action: "retire" }, "Retired")}>
            Retire
          </Button>
        ) : null}
      </div>
    </div>
  );
}
