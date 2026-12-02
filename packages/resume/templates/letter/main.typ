// letter: cover letters (kind=letter). Paragraph sections; same contract and markers as resumes.
#import "hh.typ": *

#let P = params(font_size: 11, leading: 0.65, margin: 0.9)
#set document(title: "Cover letter — " + data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("Source Sans 3", "Inter"), size: P.font_size, lang: "en", hyphenate: false)
#set par(leading: P.leading, justify: false, spacing: 1.1em * P.spacing)

#block(breakable: false)[
  #marker("header", "entry-start")
  #text(size: P.font_size * 1.5, weight: "bold", data.meta.name)
  \ #contact-items(data.meta).join("  |  ")
  #marker("header", "entry-end")
]
#v(1.2em * P.spacing)
#let ex = data.meta.extra
#if ex.at("date", default: none) != none [#ex.date #v(0.6em)]
#if ex.at("recipient", default: none) != none [#ex.recipient #v(0.6em)]

#for s in data.sections {
  marker(s.id, "section-start")
  for b in s.blocks {
    if b.type == "paragraph" {
      block(breakable: false, width: 100%)[#marker(b.id, "entry-start")#mk(b.text)#marker(b.id, "entry-end")]
    } else if b.type == "bullets" {
      for it in b.items { block(breakable: false)[#marker(it.id, "entry-start")• #mk(it.text)#marker(it.id, "entry-end")] }
    } else if b.type == "entry" {
      block(breakable: false)[#marker(b.id, "entry-start")*#mk(b.title)* #for bl in b.bullets [\ • #mk(bl.text)]#marker(b.id, "entry-end")]
    } else if b.type == "raw" { eval(b.code, mode: "markup") }
  }
  marker(s.id, "section-end")
}
#doc-marker(P)
