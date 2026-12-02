"use client";

import { Pause, Play } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export function KillSwitch({ paused }: { paused: boolean }) {
  const router = useRouter();
  return (
    <Button
      variant={paused ? "success" : "danger"}
      data-testid="kill-switch"
      onClick={async () => {
        const res = await fetch("/api/pause", { method: "POST", body: JSON.stringify({ paused: !paused }) });
        if (!res.ok) toast.error("Could not change pause state");
        router.refresh();
      }}
    >
      {paused ? <Play size={14} /> : <Pause size={14} />}
      {paused ? "Resume everything" : "Kill switch: pause everything"}
    </Button>
  );
}

export function AckBreaker({ site }: { site: string }) {
  const router = useRouter();
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid={`ack-${site}`}
      onClick={async () => {
        const res = await fetch("/api/breakers", { method: "POST", body: JSON.stringify({ site }) });
        if (!res.ok) toast.error(await res.text());
        else toast.success(`${site} acknowledged`);
        router.refresh();
      }}
    >
      Acknowledge
    </Button>
  );
}
