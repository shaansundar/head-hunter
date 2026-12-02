import { type ApplicationState, applicationMachine } from "@hh/core";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { applicationEvents, applications } from "../schema";
import { recordEvent } from "./timeline";

export type Application = typeof applications.$inferSelect;

export function applyIdempotencyKey(postingId: string) {
  return `apply:${postingId}`;
}

/** One application per posting (key `apply:{postingId}`): returns the existing row or creates a draft. */
export async function ensureApplication(args: {
  postingId: string;
  matchId?: string | null;
  trackId?: string | null;
}): Promise<{ app: Application; created: boolean }> {
  const key = applyIdempotencyKey(args.postingId);
  const [created] = await getDb()
    .insert(applications)
    .values({
      postingId: args.postingId,
      matchId: args.matchId ?? null,
      trackId: args.trackId ?? null,
      idempotencyKey: key,
      status: "draft",
    })
    .onConflictDoNothing({ target: applications.idempotencyKey })
    .returning();
  if (created) {
    await recordEvent({ entity: { kind: "application", id: created.id }, type: "created", to: "draft" });
    return { app: created, created: true };
  }
  const [existing] = await getDb().select().from(applications).where(eq(applications.idempotencyKey, key)).limit(1);
  return { app: existing!, created: false };
}

export async function getApplication(id: string): Promise<Application | null> {
  const [a] = await getDb().select().from(applications).where(eq(applications.id, id)).limit(1);
  return a ?? null;
}

export async function addApplicationEvent(
  applicationId: string,
  type: string,
  data: Record<string, unknown> = {},
  artifactIds: string[] = [],
) {
  await getDb().insert(applicationEvents).values({ applicationId, type, data, artifactIds });
}

export async function listApplicationEvents(applicationId: string) {
  return getDb()
    .select()
    .from(applicationEvents)
    .where(eq(applicationEvents.applicationId, applicationId))
    .orderBy(desc(applicationEvents.at));
}

/** Validated status transition (SPEC §6.3) with timeline + application event + live update; extra columns optional. */
export async function setApplicationStatus(
  id: string,
  to: ApplicationState,
  opts: { data?: Record<string, unknown>; set?: Partial<typeof applications.$inferInsert> } = {},
): Promise<Application> {
  const app = await getApplication(id);
  if (!app) throw new Error(`application ${id} not found`);
  const from = app.status as ApplicationState;
  if (from !== to) applicationMachine.assert(from, to);
  const [row] = await getDb()
    .update(applications)
    .set({ ...(opts.set ?? {}), status: to, updatedAt: new Date() })
    .where(eq(applications.id, id))
    .returning();
  if (from !== to) {
    await recordEvent({ entity: { kind: "application", id }, type: "status", from, to, data: opts.data });
    await addApplicationEvent(id, `status:${to}`, opts.data ?? {});
    await publish({ type: "application.changed", id, from, to });
  }
  return row!;
}

export async function updateApplication(
  id: string,
  set: Partial<typeof applications.$inferInsert>,
): Promise<Application> {
  const [row] = await getDb()
    .update(applications)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(applications.id, id))
    .returning();
  return row!;
}
