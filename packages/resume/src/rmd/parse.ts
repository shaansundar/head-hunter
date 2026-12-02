import YAML from "yaml";
import { type Attrs, type Block, type Bullet, ResumeAST, ResumeMeta, type Section } from "./ast";
import { slug } from "./from-profile";

export interface ParseIssue {
  line: number;
  severity: "error" | "warning";
  message: string;
}

export interface ParseResult {
  ast: ResumeAST;
  issues: ParseIssue[];
}

const ATTR_RE = /\s*\{(#[A-Za-z0-9_-]+)?((?:\s+[A-Za-z][\w-]*(?:=(?:"(?:[^"\\]|\\.)*"|[^\s}]*))?)*)\s*\}\s*$/;
const KV_RE = /([A-Za-z][\w-]*)(?:=(?:"((?:[^"\\]|\\.)*)"|([^\s}]*)))?/g;

/** Splits a trailing `{#id k=v}` attribute block off a line. */
export function splitAttrs(line: string): { text: string; id: string | null; attrs: Attrs } {
  const m = line.match(ATTR_RE);
  if (!m || (!m[1] && !m[2]?.trim())) return { text: line.trimEnd(), id: null, attrs: {} };
  const attrs: Attrs = {};
  for (const kv of (m[2] ?? "").matchAll(KV_RE)) {
    attrs[kv[1]!] = kv[2] !== undefined ? kv[2].replace(/\\"/g, '"') : (kv[3] ?? "");
  }
  return { text: line.slice(0, m.index).trimEnd(), id: m[1] ? m[1].slice(1) : null, attrs };
}

/**
 * RMD → ResumeAST (SPEC §9.2). `##` section, `### Title | Org` entry, `::` meta, `-` bullets, paragraphs, a fenced
 * ```typst block as raw Typst, `{#id k=v}` attributes. Missing IDs come back empty; call assignIds().
 */
export function parseRmd(src: string): ParseResult {
  const issues: ParseIssue[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let metaRaw: unknown = {};
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (end < 0) {
      issues.push({ line: 1, severity: "error", message: "front matter is not closed with ---" });
    } else {
      try {
        metaRaw = YAML.parse(lines.slice(1, end).join("\n")) ?? {};
      } catch (e) {
        issues.push({ line: 2, severity: "error", message: `front matter: ${(e as Error).message}` });
      }
      i = end + 1;
    }
  }
  const metaParsed = ResumeMeta.safeParse(metaRaw);
  if (!metaParsed.success) {
    for (const iss of metaParsed.error.issues) {
      issues.push({ line: 1, severity: "error", message: `front matter ${iss.path.join(".")}: ${iss.message}` });
    }
  }
  const meta = metaParsed.success ? metaParsed.data : ResumeMeta.parse({});

  const sections: Section[] = [];
  let section: Section | null = null;
  let block: Block | null = null;
  let para: string[] = [];
  let paraAttrs: { id: string | null; attrs: Attrs } = { id: null, attrs: {} };

  const flushPara = () => {
    if (!para.length) return;
    const text = para.join(" ");
    if (block?.type === "entry" && block.bullets.length === 0) {
      block.body.push(text);
    } else {
      if (!section) {
        section = { id: "", title: "", attrs: {}, blocks: [] };
        sections.push(section);
      }
      block = { type: "paragraph", id: paraAttrs.id ?? "", text, attrs: paraAttrs.attrs };
      section.blocks.push(block);
      block = null;
    }
    para = [];
    paraAttrs = { id: null, attrs: {} };
  };

  const ensureSection = (lineNo: number) => {
    if (!section) {
      issues.push({ line: lineNo, severity: "warning", message: "content before the first ## section" });
      section = { id: "", title: "", attrs: {}, blocks: [] };
      sections.push(section);
    }
    return section;
  };

  for (; i < lines.length; i++) {
    const raw = lines[i]!;
    const lineNo = i + 1;
    const line = raw.trimEnd();
    if (line.trim() === "") {
      flushPara();
      continue;
    }
    const fence = line.match(/^```typst\b(.*)$/);
    if (fence) {
      flushPara();
      const s = ensureSection(lineNo);
      const { id } = splitAttrs(fence[1] ?? "");
      const code: string[] = [];
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() !== "```") code.push(lines[j++]!);
      if (j >= lines.length) issues.push({ line: lineNo, severity: "error", message: "unclosed ```typst block" });
      issues.push({
        line: lineNo,
        severity: "warning",
        message: "raw Typst block (escape hatch): not checked by ATS lint",
      });
      s.blocks.push({ type: "raw_typst", id: id ?? "", code: code.join("\n") });
      block = null;
      i = j;
      continue;
    }
    if (line.startsWith("## ")) {
      flushPara();
      const { text, id, attrs } = splitAttrs(line.slice(3));
      section = { id: id ?? "", title: text.trim(), attrs, blocks: [] };
      sections.push(section);
      block = null;
      continue;
    }
    if (line.startsWith("### ")) {
      flushPara();
      const s = ensureSection(lineNo);
      const { text, id, attrs } = splitAttrs(line.slice(4));
      const sep = text.indexOf(" | ");
      block = {
        type: "entry",
        id: id ?? "",
        title: (sep >= 0 ? text.slice(0, sep) : text).trim(),
        org: sep >= 0 ? text.slice(sep + 3).trim() || null : null,
        meta: null,
        attrs,
        body: [],
        bullets: [],
      };
      s.blocks.push(block);
      continue;
    }
    if (line.startsWith("::")) {
      flushPara();
      if (block?.type === "entry") block.meta = line.slice(2).trim() || null;
      else issues.push({ line: lineNo, severity: "warning", message: ":: meta line outside an entry" });
      continue;
    }
    const bm = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bm) {
      flushPara();
      const { text, id, attrs } = splitAttrs(bm[1]!);
      const bullet: Bullet = { id: id ?? "", text: text.trim(), attrs };
      if (block?.type === "entry") block.bullets.push(bullet);
      else {
        const s = ensureSection(lineNo);
        if (block?.type !== "bullets") {
          block = { type: "bullets", id: "", items: [] };
          s.blocks.push(block);
        }
        block.items.push(bullet);
      }
      continue;
    }
    if (line.startsWith("# ")) {
      issues.push({
        line: lineNo,
        severity: "warning",
        message: "# headings are not used; the name comes from front matter",
      });
      continue;
    }
    // paragraph text (possibly with trailing attrs)
    ensureSection(lineNo);
    if (block?.type === "bullets") block = null;
    const { text, id, attrs } = splitAttrs(line);
    para.push(text.trim());
    if (id || Object.keys(attrs).length) paraAttrs = { id, attrs };
  }
  flushPara();
  return { ast: { meta, sections }, issues };
}

/** Fills missing or duplicate IDs with stable slugs (sections, entries, paragraphs, bullets, raw blocks). */
export function assignIds(ast: ResumeAST): ResumeAST {
  const used = new Set<string>();
  // Pre-claim explicit IDs in document order so they win over generated ones.
  const explicit = new Set<string>();
  for (const s of ast.sections) {
    if (s.id) explicit.add(s.id);
    for (const b of s.blocks) {
      if (b.id && b.type !== "bullets") explicit.add(b.id);
      const items = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : [];
      for (const it of items) if (it.id) explicit.add(it.id);
    }
  }
  const take = (want: string, base: string) => {
    if (want && explicit.has(want) && !used.has(want)) {
      used.add(want);
      return want;
    }
    let id = base || "x";
    for (let n = 2; used.has(id) || explicit.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
  const sections = ast.sections.map((s) => {
    const sid = take(s.id, slug(s.title || "section"));
    let listN = 0;
    const blocks: Block[] = s.blocks.map((b) => {
      switch (b.type) {
        case "entry": {
          const id = take(b.id, `${sid}-${slug(b.org ?? b.title, 16)}`);
          return { ...b, id, bullets: b.bullets.map((bl, k) => ({ ...bl, id: take(bl.id, `${id}-b${k + 1}`) })) };
        }
        case "paragraph":
          return { ...b, id: take(b.id, `${sid}-p`) };
        case "bullets": {
          listN++;
          const id = listN === 1 ? `${sid}-list` : `${sid}-list-${listN}`;
          used.add(id);
          return { ...b, id, items: b.items.map((bl, k) => ({ ...bl, id: take(bl.id, `${sid}-i${k + 1}`) })) };
        }
        case "raw_typst":
          return { ...b, id: take(b.id, `${sid}-raw`) };
        default:
          throw new Error("unknown block type");
      }
    });
    return { ...s, id: sid, blocks };
  });
  return ResumeAST.parse({ ...ast, sections });
}

/** parse + assignIds. */
export function parseRmdWithIds(src: string): ParseResult {
  const r = parseRmd(src);
  return { ast: assignIds(r.ast), issues: r.issues };
}
