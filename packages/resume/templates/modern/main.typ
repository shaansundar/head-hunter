// modern: single column with an accent color, a stronger name block and small-caps section labels.
#import "hh.typ": *

#let P = params(font_size: 10.5, leading: 0.58, margin: 0.7)
#let accent = rgb("#0f5e6e")
#set document(title: data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("Source Sans 3", "Inter"), size: P.font_size * 1.04, lang: "en", hyphenate: false)
#set par(leading: P.leading, justify: false, spacing: P.leading)
#show link: set text(fill: accent)

#let heading-fn(title) = grid(
  columns: (auto, 1fr),
  column-gutter: 0.6em,
  align: horizon,
  text(size: P.font_size * 1.1, weight: "bold", fill: accent, smallcaps(title)),
  line(length: 100%, stroke: 0.6pt + accent.lighten(40%)),
)

#let entry-fn(e, first: false) = block(breakable: false, width: 100%, above: if first { 0pt } else { 0.6 * P.spacing * P.font_size }, below: 0pt)[
  #marker(e.id, "entry-start")
  #grid(
    columns: (1fr, auto),
    column-gutter: 1em,
    [#text(weight: "bold", mk(e.title))#if e.org != none [ #text(fill: accent)[·] #text(weight: "semibold", mk(e.org))]],
    align(right, text(fill: luma(90))[#if e.meta != none [#mk(e.meta)]]),
  )
  #for p in e.body [#text(fill: luma(60), mk(p)) \ ]
  #entry-bullets(P, e.bullets, bullet-marker: text(fill: accent)[▸])
  #marker(e.id, "entry-end")
]

#block(breakable: false)[
  #marker("header", "entry-start")
  #text(size: P.font_size * 2.2, weight: "bold", fill: accent, data.meta.name)
  #if data.meta.headline != none [ \ #text(size: P.font_size * 1.15, weight: "semibold", data.meta.headline)]
  \ #text(fill: luma(70), contact-items(data.meta).join([ #text(fill: accent)[•] ]))
  #marker("header", "entry-end")
]

#render-sections(P, heading-fn, entry-fn, bullet-marker: text(fill: accent)[▸])
#doc-marker(P)
