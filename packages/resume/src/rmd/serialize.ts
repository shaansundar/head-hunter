import YAML from "yaml";
import type { Attrs, Block, Bullet, ResumeAST } from "./ast";

/** `{#id k=v ...}` with stable key order (fact, prio, lock, then the rest alphabetically). */
export function formatAttrs(id: string | null, attrs: Attrs = {}): string {
  const order = ["fact", "prio", "lock"];
  const keys = Object.keys(attrs).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  const parts: string[] = [];
  if (id) parts.push(`#${id}`);
  for (const k of keys) {
    const v = attrs[k] ?? "";
    parts.push(/[\s}"]/.test(v) ? `${k}="${v.replace(/"/g, '\\"')}"` : `${k}=${v}`);
  }
  return parts.length ? ` {${parts.join(" ")}}` : "";
}

function bulletLine(b: Bullet): string {
  return `- ${b.text}${formatAttrs(b.id, b.attrs)}`;
}

function frontMatter(ast: ResumeAST): string {
  const m = ast.meta;
  const fm: Record<string, unknown> = { name: m.name };
  if (m.headline) fm.headline = m.headline;
  const contact: Record<string, unknown> = {};
  if (m.contact.email) contact.email = m.contact.email;
  if (m.contact.phone) contact.phone = m.contact.phone;
  if (m.contact.location) contact.location = m.contact.location;
  if (m.contact.links.length) contact.links = m.contact.links;
  if (Object.keys(contact).length) fm.contact = contact;
  fm.template = m.template;
  fm.page_budget = m.page_budget;
  fm.style = { density: m.style.density };
  if (m.kind !== "resume") fm.kind = m.kind;
  if (Object.keys(m.extra).length) fm.extra = m.extra;
  const doc = new YAML.Document(fm);
  for (const item of (doc.getIn(["contact", "links"]) as YAML.YAMLSeq | undefined)?.items ?? []) {
    (item as YAML.YAMLMap).flow = true;
  }
  const style = doc.get("style") as YAML.YAMLMap | undefined;
  if (style) style.flow = true;
  return `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---`;
}

function blockLines(b: Block): string[] {
  switch (b.type) {
    case "entry": {
      const lines = [`### ${b.title}${b.org ? ` | ${b.org}` : ""}${formatAttrs(b.id, b.attrs)}`];
      if (b.meta) lines.push(`:: ${b.meta}`);
      for (const p of b.body) lines.push(p);
      for (const bl of b.bullets) lines.push(bulletLine(bl));
      return lines;
    }
    case "paragraph":
      return [`${b.text}${formatAttrs(b.id, b.attrs)}`];
    case "bullets":
      return b.items.map(bulletLine);
    case "raw_typst":
      return [`\`\`\`typst {#${b.id}}`, ...b.code.replace(/\n$/, "").split("\n"), "```"];
  }
}

/** ResumeAST → RMD text. parse(serialize(ast)) round-trips. */
export function serializeRmd(ast: ResumeAST): string {
  const out: string[] = [frontMatter(ast), ""];
  for (const s of ast.sections) {
    out.push(`## ${s.title}${formatAttrs(s.id, s.attrs)}`);
    for (const b of s.blocks) {
      out.push(...blockLines(b));
      if (b.type === "entry" || b.type === "raw_typst") out.push("");
    }
    if (out.at(-1) !== "") out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
