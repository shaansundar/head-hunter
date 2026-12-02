"use client";

import { Pause, Play } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fmtAgo } from "@/lib/utils";
import { useLive, useLiveConnected } from "./live";

export function StatusBar(props: { paused: boolean; heartbeatAt: string | null; dryRunEnv: boolean }) {
  const [paused, setPaused] = React.useState(props.paused);
  const [beat, setBeat] = React.useState(props.heartbeatAt);
  const [, tick] = React.useState(0);
  const connected = useLiveConnected();
  useLive((e) => {
    if (e.type === "pause.changed") setPaused(Boolean(e.paused));
    if (e.type === "worker.heartbeat" && typeof e.at === "string") setBeat(e.at);
  });
  React.useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);
  const workerUp = beat ? Date.now() - new Date(beat).getTime() < 3 * 60_000 : false;

  async function toggle() {
    const res = await fetch("/api/pause", { method: "POST", body: JSON.stringify({ paused: !paused }) });
    if (!res.ok) toast.error("Could not change pause state");
  }

  return (
    <div className="flex items-center gap-2 text-xs" data-testid="status-bar">
      {props.dryRunEnv ? <Badge tone="info">dry-run</Badge> : <Badge tone="warn">live</Badge>}
      {/* The relative time differs by a second between the server render and the browser. */}
      <Badge tone={workerUp ? "good" : "bad"} title={beat ?? undefined} suppressHydrationWarning>
        worker {workerUp ? "up" : "down"} · {fmtAgo(beat)}
      </Badge>
      <Badge tone={connected ? "neutral" : "warn"}>{connected ? "live" : "reconnecting"}</Badge>
      <span data-testid="pause-state">
        {paused ? <Badge tone="bad">PAUSED</Badge> : <Badge tone="good">running</Badge>}
      </span>
      <Button size="sm" variant={paused ? "success" : "danger"} onClick={toggle} data-testid="pause-toggle">
        {paused ? <Play size={12} /> : <Pause size={12} />}
        {paused ? "Resume" : "Pause all"}
      </Button>
    </div>
  );
}
