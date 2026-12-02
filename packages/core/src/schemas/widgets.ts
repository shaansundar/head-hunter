import { z } from "zod";

/** Typed `ask_user` widget specs the dashboard renders (SPEC §7.2). Each always offers skip and "I'd rather explain". */
const Option = z.object({ value: z.string(), label: z.string() });

export const Widget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("single_select"), options: z.array(Option).min(2) }),
  z.object({
    type: z.literal("multi_select"),
    options: z.array(Option).min(2),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
  }),
  z.object({
    type: z.literal("scale"),
    min: z.number().int().default(1),
    max: z.number().int().default(5),
    minLabel: z.string().optional(),
    maxLabel: z.string().optional(),
  }),
  z.object({ type: z.literal("short_text"), placeholder: z.string().optional() }),
  z.object({ type: z.literal("long_text"), placeholder: z.string().optional() }),
  z.object({
    type: z.literal("number"),
    unit: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
  z.object({ type: z.literal("money_range"), currency: z.string() }),
  z.object({ type: z.literal("date") }),
  z.object({ type: z.literal("rank"), items: z.array(z.string()).min(2) }),
  z.object({ type: z.literal("confirm_fact"), factRef: z.string(), summary: z.string() }),
]);
export type Widget = z.infer<typeof Widget>;

/** What the UI posts back. `explain` and `skip` are always available. */
export const WidgetAnswer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("value"), value: z.unknown() }),
  z.object({ kind: z.literal("explain"), text: z.string() }),
  z.object({ kind: z.literal("skip") }),
]);
export type WidgetAnswer = z.infer<typeof WidgetAnswer>;

export const INTERVIEW_SECTIONS = ["roles", "preferences", "aspirations", "logistics", "review"] as const;
export const InterviewSection = z.enum(INTERVIEW_SECTIONS);
export type InterviewSection = z.infer<typeof InterviewSection>;

export const SECTION_LABELS: Record<InterviewSection, string> = {
  roles: "Roles deep-dive",
  preferences: "Preferences and constraints",
  aspirations: "Aspirations and pivots",
  logistics: "Logistics",
  review: "Review",
};
