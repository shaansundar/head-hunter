import { activeVertical, desc, getDb, inArray, tracks } from "@hh/db";
import { VerticalFlow } from "@/components/vertical/vertical";
import { verticalView } from "@/lib/vertical";

export const dynamic = "force-dynamic";

/** A new vertical on request (ADR 010): describe a role, answer a few questions, confirm the track. */
export default async function NewVerticalPage() {
  const live = await getDb()
    .select({ title: tracks.title, status: tracks.status })
    .from(tracks)
    .where(inArray(tracks.status, ["proposed", "active", "paused"]))
    .orderBy(desc(tracks.createdAt));
  return <VerticalFlow initial={await verticalView(await activeVertical())} tracks={live} />;
}
