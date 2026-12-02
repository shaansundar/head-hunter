import { z } from "zod";

/** `{#id key=value}` attributes. Known keys: fact (comma-separated refs), prio (1 = highest), lock. */
export const Attrs = z.record(z.string(), z.string());
export type Attrs = z.infer<typeof Attrs>;

export const Bullet = z.object({
  id: z.string(),
  /** Inline RMD: **bold**, *italic*, [text](url). */
  text: z.string(),
  attrs: Attrs.default({}),
});
export type Bullet = z.infer<typeof Bullet>;

export const EntryBlock = z.object({
  type: z.literal("entry"),
  id: z.string(),
  title: z.string(),
  org: z.string().nullable().default(null),
  /** Raw `::` meta line, e.g. "Bengaluru · Jan 2021 – Present". */
  meta: z.string().nullable().default(null),
  attrs: Attrs.default({}),
  /** Paragraph text under the entry before its bullets. */
  body: z.array(z.string()).default([]),
  bullets: z.array(Bullet).default([]),
});
export type EntryBlock = z.infer<typeof EntryBlock>;

export const ParagraphBlock = z.object({
  type: z.literal("paragraph"),
  id: z.string(),
  text: z.string(),
  attrs: Attrs.default({}),
});
export type ParagraphBlock = z.infer<typeof ParagraphBlock>;

export const BulletsBlock = z.object({
  type: z.literal("bullets"),
  id: z.string(),
  items: z.array(Bullet),
});
export type BulletsBlock = z.infer<typeof BulletsBlock>;

export const RawTypstBlock = z.object({
  type: z.literal("raw_typst"),
  id: z.string(),
  code: z.string(),
});
export type RawTypstBlock = z.infer<typeof RawTypstBlock>;

export const Block = z.discriminatedUnion("type", [EntryBlock, ParagraphBlock, BulletsBlock, RawTypstBlock]);
export type Block = z.infer<typeof Block>;

export const Section = z.object({
  id: z.string(),
  title: z.string(),
  attrs: Attrs.default({}),
  blocks: z.array(Block).default([]),
});
export type Section = z.infer<typeof Section>;

export const Density = z.enum(["tight", "normal", "airy"]);

export const ResumeMeta = z.object({
  name: z.string().default(""),
  headline: z.string().nullable().default(null),
  contact: z
    .object({
      email: z.string().nullable().default(null),
      phone: z.string().nullable().default(null),
      location: z.string().nullable().default(null),
      links: z.array(z.object({ label: z.string(), url: z.string() })).default([]),
    })
    .default({ email: null, phone: null, location: null, links: [] }),
  template: z.string().default("ats-plain"),
  page_budget: z.union([z.literal(1), z.literal(2)]).default(1),
  style: z.object({ density: Density.default("normal") }).default({ density: "normal" }),
  /** Letters: recipient and date lines. */
  kind: z.enum(["resume", "letter"]).default("resume"),
  extra: z.record(z.string(), z.unknown()).default({}),
});
export type ResumeMeta = z.infer<typeof ResumeMeta>;

export const ResumeAST = z.object({
  meta: ResumeMeta,
  sections: z.array(Section),
});
export type ResumeAST = z.infer<typeof ResumeAST>;

/** Every id-bearing node in document order (sections, entries, paragraphs, bullets, raw blocks). */
export function* walkNodes(ast: ResumeAST): Generator<{
  id: string;
  kind: "section" | "entry" | "paragraph" | "bullet" | "bullets" | "raw_typst";
  node: Section | Block | Bullet;
  sectionId: string;
  parentId: string | null;
}> {
  for (const s of ast.sections) {
    yield { id: s.id, kind: "section", node: s, sectionId: s.id, parentId: null };
    for (const b of s.blocks) {
      yield { id: b.id, kind: b.type === "entry" ? "entry" : b.type, node: b, sectionId: s.id, parentId: s.id };
      const bullets = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : [];
      for (const bl of bullets) yield { id: bl.id, kind: "bullet", node: bl, sectionId: s.id, parentId: b.id };
    }
  }
}

export function factRefs(attrs: Attrs): string[] {
  return (attrs.fact ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isLocked(attrs: Attrs): boolean {
  return attrs.lock === "true" || attrs.lock === "1" || attrs.lock === "";
}
