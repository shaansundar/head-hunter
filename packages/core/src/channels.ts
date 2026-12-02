import { z } from "zod";

/** Channels that have a mode (SPEC §6.4) and a dry-run switch. */
export const CHANNELS = [
  "apply",
  "linkedin_invite",
  "linkedin_dm",
  "linkedin_read",
  "email_outreach",
  "account_create",
  "monid",
  "self_email",
] as const;
export const Channel = z.enum(CHANNELS);
export type Channel = z.infer<typeof Channel>;

export const MODES = ["off", "draft", "approve", "autopilot"] as const;
export const ChannelMode = z.enum(MODES);
export type ChannelMode = z.infer<typeof ChannelMode>;

/** Every outward side effect. Each goes through ActionGateway.execute(). */
export const ACTION_TYPES = [
  "application.submit",
  "account.create",
  "linkedin.invite",
  "linkedin.message",
  "linkedin.withdraw",
  "linkedin.profile_view",
  "linkedin.search",
  "email.send_cold",
  "email.send_followup",
  "email.send_self",
  "monid.call",
] as const;
export const ActionType = z.enum(ACTION_TYPES);
export type ActionType = z.infer<typeof ActionType>;

export const ACTION_CHANNEL: Record<ActionType, Channel> = {
  "application.submit": "apply",
  "account.create": "account_create",
  "linkedin.invite": "linkedin_invite",
  "linkedin.message": "linkedin_dm",
  // Withdrawing stale invites only shrinks the footprint: housekeeping on the read channel, not an invite.
  "linkedin.withdraw": "linkedin_read",
  "linkedin.profile_view": "linkedin_read",
  "linkedin.search": "linkedin_read",
  "email.send_cold": "email_outreach",
  "email.send_followup": "email_outreach",
  "email.send_self": "self_email",
  "monid.call": "monid",
};

/** Channels that may never run on autopilot in v1. */
export const NEVER_AUTOPILOT: ReadonlySet<Channel> = new Set(["account_create"]);
