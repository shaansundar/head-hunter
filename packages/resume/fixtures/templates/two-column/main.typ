// Seeded lint fixture: a two-column layout with Skills and Education in a left sidebar. Visually fine, but an ATS
// reads the sidebar first, so the reading order no longer matches the document order.
#import "hh.typ": *

#let P = params(font_size: 10, leading: 0.5, margin: 0.6)
#set page(paper: P.paper, margin: P.margin)
#set text(font: "Inter", size: P.font_size)

#let side-ids = ("skills", "education")
#let render(s) = [
  #marker(s.id, "section-start")
  #text(weight: "bold", upper(s.title)) \
  #for b in s.blocks {
    if b.type == "entry" [
      #marker(b.id, "entry-start")*#mk(b.title)*#if b.org != none [, #mk(b.org)] \
      #for bl in b.bullets [• #mk(bl.text) \ ]
      #marker(b.id, "entry-end")
    ] else if b.type == "paragraph" [#mk(b.text) \ ] else if b.type == "bullets" [
      #for it in b.items [• #mk(it.text) \ ]
    ]
  }
  #marker(s.id, "section-end")
  #v(6pt)
]

#text(size: 18pt, weight: "bold", data.meta.name) \
#contact-items(data.meta).join(" | ")
#v(8pt)
#grid(
  columns: (32%, 1fr),
  column-gutter: 14pt,
  [#for s in data.sections.filter(s => s.id in side-ids) { render(s) }],
  [#for s in data.sections.filter(s => s.id not in side-ids) { render(s) }],
)
#doc-marker(P)
