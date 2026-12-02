"use client";

import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface Card {
  matchId: string;
  postingId: string;
  title: string;
  company: string;
  track: string;
  tier: string | null;
  score: number | null;
  location: string;
  workplace: string;
  lane: string;
  verdict: string | null;
  eligibility: string;
}

export const LANES = [
  { id: "new", label: "To score" },
  { id: "A", label: "Tier A" },
  { id: "B", label: "Tier B" },
  { id: "C", label: "Tier C" },
  { id: "approved", label: "Approved" },
  { id: "skipped", label: "Skipped" },
  { id: "packaging", label: "Packaging" },
  { id: "pending_approval", label: "Waiting for you" },
  { id: "applied", label: "Applied" },
  { id: "interviewing", label: "Interviewing" },
  { id: "closed", label: "Closed" },
];

function CardView({ c }: { c: Card }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: c.matchId, data: c });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      style={transform ? { transform: `translate(${transform.x}px, ${transform.y}px)` } : undefined}
      className={cn(
        "cursor-grab rounded-md border border-zinc-200 bg-white p-2 text-xs shadow-sm",
        isDragging && "opacity-70 ring-2 ring-zinc-300",
      )}
      data-testid="kanban-card"
    >
      <Link
        href={`/jobs/${c.postingId}`}
        className="font-medium text-zinc-900 hover:underline"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {c.title}
      </Link>
      <div className="text-zinc-500">{c.company}</div>
      <div className="mt-1 flex flex-wrap items-center gap-1">
        {c.score !== null ? (
          <Badge tone={c.tier === "A" ? "good" : c.tier === "B" ? "info" : "neutral"}>{c.score}</Badge>
        ) : null}
        <Badge>{c.workplace}</Badge>
        {c.eligibility === "unclear" ? <Badge tone="warn">unclear</Badge> : null}
        <span className="truncate text-zinc-400">{c.location}</span>
      </div>
      <div className="mt-0.5 text-[10px] text-zinc-400">{c.track}</div>
    </div>
  );
}

function Lane({ id, label, cards }: { id: string; label: string; cards: Card[] }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <div
      ref={setNodeRef}
      className={cn("flex w-60 shrink-0 flex-col rounded-lg bg-zinc-100 p-2", isOver && "ring-2 ring-zinc-400")}
      data-testid={`lane-${id}`}
    >
      <div className="mb-2 flex items-center justify-between px-1 text-xs font-semibold text-zinc-600">
        {label} <span className="font-normal">{cards.length}</span>
      </div>
      <div className="space-y-1.5 overflow-y-auto">
        {cards.slice(0, 60).map((c) => (
          <CardView key={c.matchId} c={c} />
        ))}
      </div>
    </div>
  );
}

/** Kanban by stage. Dragging a card onto Approved or Skipped records the verdict. */
export function Kanban({ cards }: { cards: Card[] }) {
  const router = useRouter();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  async function onDragEnd(e: DragEndEvent) {
    const to = e.over?.id;
    if (to !== "approved" && to !== "skipped") return;
    const res = await fetch(`/api/matches/${e.active.id}`, {
      method: "POST",
      body: JSON.stringify({
        action: "verdict",
        verdict: to === "approved" ? "approve" : "skip",
        reason: to === "skipped" ? "other" : null,
      }),
    });
    if (!res.ok) return toast.error(await res.text());
    router.refresh();
  }
  const lanes = LANES.filter(
    (l) => ["new", "A", "B", "C", "approved", "skipped"].includes(l.id) || cards.some((c) => c.lane === l.id),
  );
  return (
    <DndContext sensors={sensors} onDragEnd={onDragEnd}>
      <div className="flex gap-3 overflow-x-auto pb-4">
        {lanes.map((l) => (
          <Lane key={l.id} id={l.id} label={l.label} cards={cards.filter((c) => c.lane === l.id)} />
        ))}
      </div>
    </DndContext>
  );
}
