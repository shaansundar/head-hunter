import type { ResumeAST } from "./ast";

/**
 * Escapes text for Typst markup mode. Every character with markup meaning is backslash-escaped, including `/`
 * (so `//` in URLs never starts a comment) and line-start list/heading/enum markers.
 */
export function escapeTypst(s: string): string {
  let out = s.replace(/[\\#*_`$<>@[\]~/=]/g, (c) => `\\${c}`);
  // Markers that only matter at the start of a markup string: list "-", enum "+", numbered "1."
  out = out.replace(/^(\s*)([-+])/, "$1\\$2").replace(/^(\s*\d+)\./, "$1\\.");
  return out;
}

/** Escapes a string literal for Typst code mode ("..."). */
export function typstString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * RMD inline markup → Typst markup. Only **bold**, *italic*, _italic_ and [text](url) become markup; everything
 * else is escaped literally.
 */
export function inlineToTypst(src: string): string {
  let out = "";
  let i = 0;
  const lit = (s: string) => escapeTypst(s);
  const emitLit = (s: string) => {
    // escape line-start markers only at the very beginning of the whole string
    out += out === "" ? lit(s) : s.replace(/[\\#*_`$<>@[\]~/=]/g, (c) => `\\${c}`);
  };
  while (i < src.length) {
    const rest = src.slice(i);
    let m = rest.match(/^\*\*(.+?)\*\*/);
    if (m) {
      out += `#strong[${inlineToTypst(m[1]!)}]`;
      i += m[0].length;
      continue;
    }
    m = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
    if (m) {
      out += `#link(${typstString(m[2]!)})[${inlineToTypst(m[1]!)}]`;
      i += m[0].length;
      continue;
    }
    m = rest.match(/^\*([^*\s][^*]*?)\*/) ?? rest.match(/^_([^_\s][^_]*?)_(?![A-Za-z0-9])/);
    if (m && (i === 0 || !/[A-Za-z0-9]/.test(src[i - 1]!))) {
      out += `#emph[${inlineToTypst(m[1]!)}]`;
      i += m[0].length;
      continue;
    }
    // literal run up to the next potential markup start
    const next = rest.slice(1).search(/\*|\[|_/);
    const chunk = next < 0 ? rest : rest.slice(0, next + 1);
    emitLit(chunk);
    i += chunk.length;
  }
  return out;
}

/** Plain text of RMD inline markup (for lint and diffs). */
export function inlineToPlain(src: string): string {
  return src
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/(^|[^A-Za-z0-9])\*([^*\s][^*]*?)\*/g, "$1$2")
    .replace(/(^|[^A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9])/g, "$1$2");
}

export interface TemplateData {
  meta: {
    name: string;
    headline: string | null;
    contact: {
      email: string | null;
      phone: string | null;
      location: string | null;
      links: { label: string; url: string }[];
    };
    kind: string;
    extra: Record<string, unknown>;
  };
  sections: {
    id: string;
    title: string;
    blocks: (
      | {
          type: "entry";
          id: string;
          title: string;
          org: string | null;
          meta: string | null;
          /** The `::` line split for layout: place and work mode, and the dates (the last part when it has a year). */
          where: string | null;
          when: string | null;
          /** The id of the section the entry sits in (templates may lay out experience differently). */
          section: string;
          body: string[];
          bullets: { id: string; text: string }[];
        }
      | { type: "paragraph"; id: string; text: string }
      | { type: "bullets"; id: string; items: { id: string; text: string }[] }
      | { type: "raw"; id: string; code: string }
    )[];
  }[];
}

const DATES = /\b(19|20)\d{2}\b|['’]\d{2}\b|\b(present|current|now|ongoing)\b/i;

/**
 * Splits an entry's `::` line ("Remote · Jun 2022 – Aug 2022") into where and when. The last " · " part is the
 * dates when it carries a year or "Present"; otherwise the whole line is the place.
 */
export function splitEntryMeta(meta: string | null): { where: string | null; when: string | null } {
  const m = meta?.trim();
  if (!m) return { where: null, when: null };
  const parts = m.split(/\s+·\s+/);
  const last = parts.at(-1)!;
  if (!DATES.test(last)) return { where: m, when: null };
  const where = parts.slice(0, -1).join(" · ");
  return { where: where || null, when: last };
}

/**
 * The template contract's data.json: every text field is Typst markup produced by inlineToTypst (the template
 * renders it with `eval(text, mode: "markup")`); meta fields are plain strings rendered literally.
 */
export function astToTemplateData(ast: ResumeAST): TemplateData {
  return {
    meta: {
      name: ast.meta.name,
      headline: ast.meta.headline,
      contact: ast.meta.contact,
      kind: ast.meta.kind,
      extra: ast.meta.extra,
    },
    sections: ast.sections.map((s) => ({
      id: s.id,
      title: s.title,
      blocks: s.blocks.map((b) => {
        switch (b.type) {
          case "entry": {
            const { where, when } = splitEntryMeta(b.meta);
            return {
              type: "entry" as const,
              id: b.id,
              title: inlineToTypst(b.title),
              org: b.org ? inlineToTypst(b.org) : null,
              meta: b.meta ? inlineToTypst(b.meta) : null,
              where: where ? inlineToTypst(where) : null,
              when: when ? inlineToTypst(when) : null,
              section: s.id,
              body: b.body.map(inlineToTypst),
              bullets: b.bullets.map((x) => ({ id: x.id, text: inlineToTypst(x.text) })),
            };
          }
          case "paragraph":
            return { type: "paragraph" as const, id: b.id, text: inlineToTypst(b.text) };
          case "bullets":
            return {
              type: "bullets" as const,
              id: b.id,
              items: b.items.map((x) => ({ id: x.id, text: inlineToTypst(x.text) })),
            };
          case "raw_typst":
            return { type: "raw" as const, id: b.id, code: b.code };
          default:
            throw new Error("unknown block type");
        }
      }),
    })),
  };
}
