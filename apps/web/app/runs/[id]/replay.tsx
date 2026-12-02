"use client";

import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export function ReplayButton({ runId }: { runId: string }) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={async () => {
        const res = await fetch(`/api/runs/${runId}/replay`, { method: "POST" });
        if (res.ok) toast.success("Replay queued (dry-run)");
        else toast.error(await res.text());
      }}
    >
      <RotateCcw size={13} /> Replay in dry-run
    </Button>
  );
}
