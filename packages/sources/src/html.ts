import * as cheerio from "cheerio";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
  "#x2F": "/",
  "#x27": "'",
};

/** Decodes HTML entities (including double-escaped Greenhouse content). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (ENTITIES[e]) return ENTITIES[e]!;
    if (e.startsWith("#x")) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(Number(e.slice(1)));
    return m;
  });
}

/** Converts job-description HTML into compact Markdown (headings, lists, paragraphs, links, emphasis). */
export function htmlToMarkdown(html: string | null | undefined): string {
  if (!html) return "";
  let src = html;
  if (/&lt;\s*[a-z]/i.test(src) && !/<\s*[a-z]/i.test(src)) src = decodeEntities(src);
  const $ = cheerio.load(src);
  $("script, style, noscript").remove();
  const out: string[] = [];
  const inline = (el: cheerio.Cheerio<any>): string => {
    let s = "";
    el.contents().each((_, n) => {
      if (n.type === "text") s += (n as unknown as { data: string }).data;
      else if (n.type === "tag") {
        const t = $(n);
        const tag = (n as unknown as { name: string }).name;
        const inner = inline(t);
        if (tag === "strong" || tag === "b") s += inner.trim() ? `**${inner.trim()}**` : "";
        else if (tag === "em" || tag === "i") s += inner.trim() ? `*${inner.trim()}*` : "";
        else if (tag === "a") s += t.attr("href") && inner.trim() ? `[${inner.trim()}](${t.attr("href")})` : inner;
        else if (tag === "br") s += "\n";
        else s += inner;
      }
    });
    return s;
  };
  const block = (el: cheerio.Cheerio<any>) => {
    el.children().each((_, n) => {
      const t = $(n);
      const tag = (n as unknown as { name: string }).name;
      if (/^h[1-6]$/.test(tag)) out.push(`\n### ${inline(t).trim()}\n`);
      else if (tag === "ul" || tag === "ol") {
        t.children("li").each((i, li) => {
          out.push(`${tag === "ol" ? `${i + 1}.` : "-"} ${inline($(li)).replace(/\s+/g, " ").trim()}`);
        });
        out.push("");
      } else if (tag === "p" || tag === "blockquote")
        out.push(
          `${inline(t)
            .replace(/[ \t]+/g, " ")
            .trim()}\n`,
        );
      else if (tag === "div" || tag === "section" || tag === "article" || tag === "span" || tag === "body") {
        if (t.children("p, ul, ol, div, h1, h2, h3, h4, h5, h6, section").length) block(t);
        else {
          const s = inline(t).trim();
          if (s) out.push(`${s}\n`);
        }
      } else {
        const s = inline(t).trim();
        if (s) out.push(s);
      }
    });
  };
  block($("body").length ? $("body") : $.root());
  return out
    .join("\n")
    .replace(/ /g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripHtml(html: string | null | undefined): string {
  if (!html) return "";
  return cheerio.load(decodeEntities(html)).text().replace(/\s+/g, " ").trim();
}
