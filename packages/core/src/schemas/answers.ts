import { z } from "zod";

/** Application-form questions, normalized across ATSs (SPEC §10.2, §10.3). */
export const FormQuestionType = z.enum([
  "text",
  "textarea",
  "select",
  "multi_select",
  "boolean",
  "file",
  "number",
  "date",
  "location",
]);
export type FormQuestionType = z.infer<typeof FormQuestionType>;

export const STANDARD_FIELDS = [
  "first_name",
  "last_name",
  "full_name",
  "preferred_name",
  "email",
  "phone",
  "resume",
  "cover_letter",
  "linkedin",
  "github",
  "website",
  "location",
  "current_company",
  "current_title",
  "pronouns",
] as const;
export const StandardField = z.enum(STANDARD_FIELDS);
export type StandardField = z.infer<typeof StandardField>;

export const FormQuestion = z.object({
  /** The ATS field name or path (used by the adapter to fill it). */
  key: z.string(),
  label: z.string(),
  description: z.string().nullable().default(null),
  type: FormQuestionType,
  required: z.boolean(),
  options: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .nullable()
    .default(null),
  standard: StandardField.nullable().default(null),
  /** Card or section title; "eeo" for voluntary demographic questions. */
  group: z.string().nullable().default(null),
});
export type FormQuestion = z.infer<typeof FormQuestion>;

export const AnswerValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]);

export const Answer = z.object({
  key: z.string(),
  label: z.string(),
  type: FormQuestionType,
  required: z.boolean(),
  value: AnswerValue,
  /** For selects: the option label shown to the user. */
  display: z.string().nullable().default(null),
  source: z.enum(["profile", "facts", "question_bank", "generated", "user", "default", "artifact"]),
  factRefs: z.array(z.string()).default([]),
  confidence: z.number(),
  status: z.enum(["ready", "needs_user", "skipped"]),
  note: z.string().nullable().default(null),
  humanTaskId: z.string().nullable().default(null),
});
export type Answer = z.infer<typeof Answer>;
