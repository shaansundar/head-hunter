import { getDb } from "../client";
import { publish } from "../events";
import { timelineEvents } from "../schema";

/** Every state transition writes a timeline event (SPEC §6.3). */
export async function recordEvent(args: {
  entity: { kind: string; id: string };
  type: string;
  from?: string | null;
  to?: string | null;
  data?: Record<string, unknown>;
}): Promise<void> {
  await getDb()
    .insert(timelineEvents)
    .values({
      entityRef: args.entity,
      entityKind: args.entity.kind,
      entityId: args.entity.id,
      type: args.type,
      fromState: args.from ?? null,
      toState: args.to ?? null,
      data: args.data ?? {},
    });
  await publish({
    type: "timeline",
    entityKind: args.entity.kind,
    entityId: args.entity.id,
    event: args.type,
    to: args.to ?? null,
  });
}
