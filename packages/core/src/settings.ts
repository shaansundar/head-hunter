import { z } from "zod";
import { CHANNELS, Channel, ChannelMode } from "./channels";

const Window = z.object({
  startHour: z.number().min(0).max(24),
  endHour: z.number().min(0).max(24),
  days: z.array(z.number().int().min(0).max(6)).optional(),
  tz: z.string().optional(),
});

export const CapsSchema = z.object({
  apply: z.object({
    daily: z.number().int(),
    weekly: z.number().int(),
    perCompany30d: z.number().int(),
    minGapMinutes: z.number(),
  }),
  linkedin_invite: z.object({ daily: z.number().int(), weekly: z.number().int() }),
  linkedin_dm: z.object({ daily: z.number().int() }),
  linkedin_profile_view: z.object({ daily: z.number().int() }),
  linkedin_search: z.object({ daily: z.number().int() }),
  email_cold: z.object({ daily: z.number().int(), perDomainDaily: z.number().int() }),
  email_followup: z.object({ daily: z.number().int(), maxPerThread: z.number().int() }),
  monid: z.object({ monthlyUsd: z.number(), perCallUsd: z.number() }),
  claude: z.object({ dailyUsd: z.number(), warnRatio: z.number() }),
});
export type Caps = z.infer<typeof CapsSchema>;

export const DEFAULT_CAPS: Caps = {
  apply: { daily: 10, weekly: 50, perCompany30d: 2, minGapMinutes: 20 },
  linkedin_invite: { daily: 15, weekly: 80 },
  linkedin_dm: { daily: 25 },
  linkedin_profile_view: { daily: 60 },
  linkedin_search: { daily: 30 },
  email_cold: { daily: 15, perDomainDaily: 3 },
  email_followup: { daily: 20, maxPerThread: 2 },
  monid: { monthlyUsd: 25, perCallUsd: 0.25 },
  claude: { dailyUsd: 20, warnRatio: 0.8 },
};

export const LocationPolicySchema = z.object({
  home_base: z.object({ city: z.string(), country: z.string(), tz: z.string() }),
  onsite_or_hybrid: z.object({ allowed_metros: z.array(z.string()) }),
  remote: z.object({
    accept_if_open_to: z.array(z.string()),
    preferred_employer_regions: z.array(z.string()),
    also_accept: z.array(z.string()),
    reject_if: z.string(),
    min_tz_overlap_hours: z.number(),
  }),
  relocation: z.boolean(),
});
export type LocationPolicy = z.infer<typeof LocationPolicySchema>;

export const DEFAULT_LOCATION_POLICY: LocationPolicy = {
  home_base: { city: "Bengaluru", country: "IN", tz: "Asia/Kolkata" },
  onsite_or_hybrid: { allowed_metros: ["Bengaluru"] },
  remote: {
    accept_if_open_to: ["IN", "APAC", "Asia", "EMEA+IN", "Worldwide", "IST overlap"],
    preferred_employer_regions: ["Europe", "UK", "Middle East", "SEA"],
    also_accept: ["US"],
    reject_if: "country-restricted remote that excludes India",
    min_tz_overlap_hours: 3,
  },
  relocation: false,
};

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const Effort = z.enum(EFFORTS);
export type Effort = z.infer<typeof Effort>;

export const AGENT_NAMES = [
  "profile_builder",
  "interviewer",
  "strategist",
  "company_scout",
  "scorer",
  "researcher",
  "tailor",
  "truth_auditor",
  "applicant",
  "contact_finder",
  "outreach_writer",
  "inbox_triage",
  "supervisor",
  "template_designer",
  /** A15: a new vertical on the owner's request (ADR 010); interactive, so medium effort. */
  "vertical_planner",
  "toy",
] as const;
export const AgentName = z.enum(AGENT_NAMES);
export type AgentName = z.infer<typeof AgentName>;

export const AgentConfigSchema = z.object({ model: z.string(), effort: Effort });
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

const HIGH = ["profile_builder", "strategist", "tailor", "truth_auditor", "supervisor", "template_designer"];
const LOW = ["scorer", "inbox_triage", "toy"];
export const DEFAULT_MODEL = "claude-opus-5-5";
/**
 * Bulk work runs on cheaper models so a Claude Pro/Max subscription's usage limits last (ADR 005): posting scoring
 * on Sonnet, email triage on Haiku. Everything that writes or judges what goes out (tailoring, the Truth Auditor,
 * outreach, the applicant) stays on Opus.
 */
export const BULK_MODELS: Partial<Record<AgentName, string>> = {
  scorer: "claude-sonnet-5-5",
  inbox_triage: "claude-haiku-5-5",
};
export const DEFAULT_AGENT_CONFIG: Record<AgentName, AgentConfig> = Object.fromEntries(
  AGENT_NAMES.map((a) => [
    a,
    {
      model: BULK_MODELS[a] ?? DEFAULT_MODEL,
      effort: HIGH.includes(a) ? "high" : LOW.includes(a) ? "low" : "medium",
    },
  ]),
) as Record<AgentName, AgentConfig>;

export const LLM_PROVIDERS = ["claude_code", "api"] as const;
export const LlmProvider = z.enum(LLM_PROVIDERS);
export type LlmProvider = z.infer<typeof LlmProvider>;

/** A Claude subscription usage window as Claude Code last reported it. */
const UsageWindow = z.object({
  utilization: z.number().nullable(),
  resetsAt: z.string().nullable(),
  status: z.string().nullable(),
});

const Breaker = z.object({
  tripped: z.boolean(),
  reason: z.string().nullable(),
  trippedAt: z.string().nullable(),
  until: z.string().nullable(),
  acknowledged: z.boolean(),
  consecutiveFailures: z.number().int(),
});
export type Breaker = z.infer<typeof Breaker>;
export const CLOSED_BREAKER: Breaker = {
  tripped: false,
  reason: null,
  trippedAt: null,
  until: null,
  acknowledged: true,
  consecutiveFailures: 0,
};

/** Every settings key, its schema and default. One row per key in the `settings` table. */
export const SETTINGS = {
  global_pause: { schema: z.boolean(), default: false },
  channel_modes: {
    schema: z.record(Channel, ChannelMode),
    default: {
      apply: "approve",
      linkedin_invite: "approve",
      linkedin_dm: "approve",
      linkedin_read: "autopilot",
      email_outreach: "approve",
      account_create: "approve",
      monid: "autopilot",
      self_email: "autopilot",
    } as Record<Channel, ChannelMode>,
  },
  /** Per-channel dry run. Only consulted when the env lock HH_DRY_RUN is false. */
  dry_run_channels: {
    schema: z.record(Channel, z.boolean()),
    default: Object.fromEntries(CHANNELS.map((c) => [c, true])) as Record<Channel, boolean>,
  },
  caps: { schema: CapsSchema, default: DEFAULT_CAPS },
  /** Allowed windows per channel (IST unless tz set). Outside = quiet hours. */
  action_windows: {
    schema: z.record(Channel, Window),
    default: {
      apply: { startHour: 10, endHour: 20 },
      linkedin_invite: { startHour: 9, endHour: 21 },
      linkedin_dm: { startHour: 9, endHour: 21 },
      linkedin_read: { startHour: 9, endHour: 21 },
      email_outreach: { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] },
      account_create: { startHour: 9, endHour: 21 },
      monid: { startHour: 0, endHour: 24 },
      self_email: { startHour: 0, endHour: 24 },
    } as Record<Channel, z.infer<typeof Window>>,
  },
  location_policy: { schema: LocationPolicySchema, default: DEFAULT_LOCATION_POLICY },
  agents: { schema: z.record(AgentName, AgentConfigSchema), default: DEFAULT_AGENT_CONFIG },
  /**
   * Where agents run (ADR 005): `claude_code` (default) drives the local Claude Code through the Agent SDK on the
   * owner's claude.ai login; `api` calls the Anthropic API with a key. `maxConcurrent` caps Claude Code processes.
   */
  llm: {
    schema: z.object({ provider: LlmProvider, maxConcurrent: z.number().int().min(1).max(6) }),
    default: { provider: "claude_code" as LlmProvider, maxConcurrent: 2 },
  },
  /** Set when the subscription's usage limit is reached: model jobs wait until `until`, then resume. */
  llm_pause: {
    schema: z.object({ until: z.string().nullable(), reason: z.string().nullable(), since: z.string().nullable() }),
    default: { until: null as string | null, reason: null as string | null, since: null as string | null },
  },
  /** Subscription usage windows from Claude Code's last rate-limit report (shown on Mission Control). */
  claude_usage: {
    schema: z.object({
      fiveHour: UsageWindow.nullable(),
      sevenDay: UsageWindow.nullable(),
      updatedAt: z.string().nullable(),
    }),
    default: {
      fiveHour: null as z.infer<typeof UsageWindow> | null,
      sevenDay: null as z.infer<typeof UsageWindow> | null,
      updatedAt: null as string | null,
    },
  },
  breakers: {
    schema: z.record(z.string(), Breaker),
    default: { linkedin: CLOSED_BREAKER } as Record<string, Breaker>,
  },
  linkedin: {
    schema: z.object({ premium: z.boolean(), noteQuotaMonthly: z.number().int() }),
    default: { premium: false, noteQuotaMonthly: 5 },
  },
  scoring: {
    schema: z.object({ tierA: z.number(), tierB: z.number() }),
    default: { tierA: 75, tierB: 60 },
  },
  notifications: {
    schema: z.object({
      telegram: z.boolean(),
      digestEmail: z.boolean(),
      digestHour: z.number(),
      digestMinute: z.number(),
    }),
    default: { telegram: true, digestEmail: true, digestHour: 8, digestMinute: 30 },
  },
  style_notes: { schema: z.record(z.string(), z.array(z.string())), default: {} as Record<string, string[]> },
  /** Before/after pairs of user edits to agent drafts, summarized into style_notes (SPEC §7.5). */
  style_edits: {
    schema: z.array(z.object({ kind: z.string(), before: z.string(), after: z.string(), at: z.string() })),
    default: [] as { kind: string; before: string; after: string; at: string }[],
  },
  /** Keep the Mac awake during working hours (IST) with `caffeinate` (optional, off by default). */
  power: {
    schema: z.object({
      caffeinate: z.boolean(),
      startHour: z.number().int().min(0).max(23),
      endHour: z.number().int().min(1).max(24),
    }),
    default: { caffeinate: false, startHour: 9, endHour: 21 },
  },
  /** Monid endpoints pinned by `hh monid:setup` (SPEC §11.2 step 6). */
  monid: {
    schema: z.object({
      endpoints: z.partialRecord(
        z.enum(["emailFinder", "emailVerifier", "personMatch"]),
        z.object({
          provider: z.string(),
          endpoint: z.string(),
          price: z.number().nullable(),
          /** Which request part each parameter goes in (live Monid API); absent: a flat input. */
          params: z
            .record(z.string(), z.enum(["queryParams", "body", "pathParams"]))
            .nullable()
            .optional(),
          defaults: z.record(z.string(), z.unknown()).default({}),
        }),
      ),
      pinnedAt: z.string().nullable(),
    }),
    default: { endpoints: {}, pinnedAt: null } as {
      endpoints: Partial<
        Record<
          "emailFinder" | "emailVerifier" | "personMatch",
          {
            provider: string;
            endpoint: string;
            price: number | null;
            params?: Record<string, "queryParams" | "body" | "pathParams"> | null;
            defaults: Record<string, unknown>;
          }
        >
      >;
      pinnedAt: string | null;
    },
  },
  /** Logged-in browser sessions (SPEC §17): set by `hh browser:login <site>`, checked daily. */
  browser_sessions: {
    schema: z.record(
      z.string(),
      z.object({
        loginUrl: z.string(),
        checkUrl: z.string(),
        status: z.enum(["ok", "expired", "unknown"]),
        lastOkAt: z.string().nullable(),
        lastCheckAt: z.string().nullable(),
        /** The signed-in account where the site shows one (Gmail's address). */
        account: z.string().nullable().optional(),
      }),
    ),
    default: {} as Record<
      string,
      {
        loginUrl: string;
        checkUrl: string;
        status: "ok" | "expired" | "unknown";
        lastOkAt: string | null;
        lastCheckAt: string | null;
        account?: string | null;
      }
    >,
  },
  /** Package building (SPEC §6.1, §9.8): tier A automatically, tier B on request; when to write a cover letter. */
  packaging: {
    schema: z.object({
      autoTierA: z.boolean(),
      letter: z.enum(["when_asked", "always", "never"]),
      maxAuditLoops: z.number().int().min(0).max(2),
    }),
    default: { autoTierA: true, letter: "when_asked" as "when_asked" | "always" | "never", maxAuditLoops: 2 },
  },
  owner: {
    schema: z.object({ email: z.string().nullable(), name: z.string().nullable() }),
    default: { email: null as string | null, name: null as string | null },
  },
  monid_endpoints: {
    schema: z.record(
      z.string(),
      z.object({ provider: z.string(), endpoint: z.string(), price: z.number().optional() }),
    ),
    default: {} as Record<string, { provider: string; endpoint: string; price?: number }>,
  },
  caffeinate: {
    schema: z.object({ enabled: z.boolean(), startHour: z.number(), endHour: z.number() }),
    default: { enabled: false, startHour: 9, endHour: 21 },
  },
  passcode: { schema: z.string().nullable(), default: null as string | null },
} as const;

export type SettingsKey = keyof typeof SETTINGS;
export type SettingsValue<K extends SettingsKey> = z.output<(typeof SETTINGS)[K]["schema"]>;
export type AllSettings = { [K in SettingsKey]: SettingsValue<K> };

export function defaultSettings(): AllSettings {
  return Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, structuredClone(v.default)])) as AllSettings;
}

/** Validates a stored value, falling back to the default (merged for objects) when invalid. */
export function parseSetting<K extends SettingsKey>(key: K, raw: unknown): SettingsValue<K> {
  const def = SETTINGS[key];
  if (raw === undefined || raw === null) return structuredClone(def.default) as SettingsValue<K>;
  const merged =
    typeof def.default === "object" && def.default !== null && !Array.isArray(def.default) && typeof raw === "object"
      ? { ...(def.default as object), ...(raw as object) }
      : raw;
  const parsed = (def.schema as z.ZodType).safeParse(merged);
  return (parsed.success ? parsed.data : structuredClone(def.default)) as SettingsValue<K>;
}
