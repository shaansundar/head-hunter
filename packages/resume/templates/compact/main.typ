// compact: dense single column in IBM Plex Sans; the only template allowed down to 9.5 pt.
#import "hh.typ": *

#let P = params(font_size: 10, leading: 0.45, margin: 0.6, spacing: 0.9)
#set document(title: data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("IBM Plex Sans", "Inter"), size: P.font_size, lang: "en", hyphenate: false)
#set par(leading: P.leading, justify: false, spacing: P.leading)

#let heading-fn(title) = stack(
  spacing: 0.18em,
  text(size: P.font_size * 1.05, weight: "bold", upper(title)),
  line(length: 100%, stroke: 0.4pt + luma(120)),
)

#let entry-fn(e, first: false) = block(breakable: false, width: 100%, above: if first { 0pt } else { 0.42 * P.spacing * P.font_size }, below: 0pt)[
  #marker(e.id, "entry-start")
  #grid(
    columns: (1fr, auto),
    column-gutter: 1em,
    [#text(weight: "bold", mk(e.title))#if e.org != none [ — #mk(e.org)]],
    align(right, text(size: P.font_size * 0.95)[#if e.meta != none [#mk(e.meta)]]),
  )
  #for p in e.body [#mk(p) \ ]
  #entry-bullets(P, e.bullets, bullet-marker: [–])
  #marker(e.id, "entry-end")
]

#block(breakable: false)[
  #marker("header", "entry-start")
  #grid(
    columns: (1fr, auto),
    align: (left + bottom, right + bottom),
    [#text(size: P.font_size * 1.7, weight: "bold", data.meta.name)#if data.meta.headline != none [ \ #data.meta.headline]],
    text(size: P.font_size * 0.95, contact-items(data.meta).join(linebreak())),
  )
  #marker("header", "entry-end")
]

#render-sections(P, heading-fn, entry-fn, bullet-marker: [–], par-gap: 0.25)
#doc-marker(P)
