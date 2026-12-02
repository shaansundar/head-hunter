import type { Channel } from "@hh/core";
import {
  and,
  approvals,
  createApproval,
  eq,
  getDb,
  getPool,
  getSetting,
  notify,
  recordEvent,
  setSetting,
} from "@hh/db";
import { onApprovalDecided } from "./approvals";

/** Graduation rule (SPEC §6.4): ≥ 20 approvals, ≤ 10% edited, zero quality rejections, over the last 60 days. */
export const GRADUATION = { minApprovals: 20, maxEditRatio: 0.1, windowDays: 60 } as const;

/** Rejections that say the agent's work was wrong (not a matter of taste about the company or timing). */
export const QUALITY_CHIPS = ["wrong role", "seniority", "other"];

type Graduatable = "apply" | "email_outreach" | "linkedin_invite" | "linkedin_dm";

/** Which approvals measure a channel. */
const SOURCES: Record<Graduatable, { kind: string; where: string }> = {
  apply: { kind: "application", where: "true" },
  email_outreach: { kind: "outreach", where: "payload->>'channel' = 'email'" },
  linkedin_invite: { kind: "outreach", where: "payload->>'kind' = 'li_invite'" },
  linkedin_dm: { kind: "outreach", where: "payload->>'kind' = 'li_dm'" },
};

export interface ChannelStats {
  channel: Graduatable;
  approved: number;
  edited: number;
  editRatio: number;
  qualityRejections: number;
  eligible: boolean;
}

export async function channelStats(channel: Graduatable): Promise<ChannelStats> {
  const s = SOURCES[channel];
  const [r] = (
    await getPool().query<{ approved: number; edited: number; quality: number }>(
      `select count(*) filter (where status = 'approved' and decided_via <> 'autopilot')::int as approved,
              count(*) filter (where status = 'approved' and decided_via <> 'autopilot' and edits is not null and edits::text not in ('null','{}'))::int as edited,
              count(*) filter (where status = 'rejected' and (reason_chip = any($2) or reason ilike '%quality%'))::int as quality
         from approvals where kind = $1 and ${s.where} and decided_at >= now() - ($3 || ' days')::interval`,
      [s.kind, QUALITY_CHIPS, String(GRADUATION.windowDays)],
    )
  ).rows;
  const approved = r?.approved ?? 0;
  const edited = r?.edited ?? 0;
  const editRatio = approved ? edited / approved : 0;
  const qualityRejections = r?.quality ?? 0;
  return {
    channel,
    approved,
    edited,
    editRatio,
    qualityRejections,
    eligible: approved >= GRADUATION.minApprovals && editRatio <= GRADUATION.maxEditRatio && qualityRejections === 0,
  };
}

/** Proposes autopilot for every eligible channel still in approve mode (one pending proposal per channel). */
export async function proposeGraduations(): Promise<string[]> {
  const modes = await getSetting("channel_modes");
  const proposed: string[] = [];
  for (const ch of Object.keys(SOURCES) as Graduatable[]) {
    if (modes[ch] !== "approve") continue;
    const st = await channelStats(ch);
    if (!st.eligible) continue;
    const pending = (
      await getDb()
        .select()
        .from(approvals)
        .where(and(eq(approvals.kind, "autopilot"), eq(approvals.status, "pending")))
    ).some((a) => (a.payload as { channel?: string }).channel === ch);
    if (pending) continue;
    await createApproval({
      kind: "autopilot",
      title: `Turn on autopilot for ${ch.replace(/_/g, " ")}?`,
      entityRef: { kind: "channel", id: ch },
      payload: {
        channel: ch,
        stats: st,
        summary: `${st.approved} approvals in ${GRADUATION.windowDays} days, ${Math.round(st.editRatio * 100)}% edited, no quality rejections. Caps, quiet hours and the kill switch still apply; any incident switches it back.`,
      },
      expiresInHours: 7 * 24,
    });
    proposed.push(ch);
  }
  return proposed;
}

onApprovalDecided("autopilot", async (a) => {
  const ch = (a.payload as { channel?: Channel }).channel;
  if (a.status !== "approved" || !ch) return { skipped: a.status };
  const modes = await getSetting("channel_modes");
  await setSetting("channel_modes", { ...modes, [ch]: "autopilot" });
  await recordEvent({ entity: { kind: "channel", id: ch }, type: "autopilot_on", data: { approvalId: a.id } });
  return { channel: ch, mode: "autopilot" };
});

/** Automatic demotion on an incident (breaker trip, uncertain submit, quality complaint). */
export async function demoteChannel(channel: Channel, reason: string): Promise<boolean> {
  const modes = await getSetting("channel_modes");
  if (modes[channel] !== "autopilot") return false;
  await setSetting("channel_modes", { ...modes, [channel]: "approve" });
  await recordEvent({ entity: { kind: "channel", id: channel }, type: "autopilot_off", data: { reason } });
  await notify({
    kind: "alert",
    title: `Autopilot off for ${channel.replace(/_/g, " ")}`,
    body: `Back to approve mode: ${reason}. It can graduate again after a clean run.`,
    priority: "high",
  });
  return true;
}

/** Incidents in the last day that must demote a channel (checked daily by the Supervisor). */
export async function demoteOnIncidents(): Promise<string[]> {
  const { rows } = await getPool().query<{ channel: string; n: number }>(
    `select channel, count(*)::int as n from action_log where status = 'failed_uncertain' and at >= now() - interval '1 day' group by 1`,
  );
  const out: string[] = [];
  for (const r of rows)
    if (await demoteChannel(r.channel as Channel, `${r.n} submit(s) with an uncertain outcome`)) out.push(r.channel);
  return out;
}
