// academic: serif (EB Garamond), centered header, small-caps headings. Suits research and publication-heavy CVs.
#import "hh.typ": *

#let P = params(font_size: 11, leading: 0.55, margin: 0.8)
#set document(title: data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("EB Garamond", "Libertinus Serif"), size: P.font_size, lang: "en", hyphenate: false)
#set par(leading: P.leading, justify: true, spacing: P.leading)

#let heading-fn(title) = stack(
  spacing: 0.25em,
  text(size: P.font_size * 1.12, weight: "semibold", smallcaps(title)),
  line(length: 100%, stroke: 0.4pt),
)

#let entry-fn(e, first: false) = block(breakable: false, width: 100%, above: if first { 0pt } else { 0.55 * P.spacing * P.font_size }, below: 0pt)[
  #marker(e.id, "entry-start")
  #grid(
    columns: (1fr, auto),
    column-gutter: 1em,
    [#text(weight: "semibold", mk(e.title))#if e.org != none [, #emph(mk(e.org))]],
    align(right)[#if e.meta != none [#mk(e.meta)]],
  )
  #for p in e.body [#mk(p) \ ]
  #entry-bullets(P, e.bullets, bullet-marker: [◦])
  #marker(e.id, "entry-end")
]

#block(breakable: false, width: 100%)[
  #marker("header", "entry-start")
  #align(center)[
    #text(size: P.font_size * 2, smallcaps(data.meta.name))
    #if data.meta.headline != none [ \ #emph(data.meta.headline)]
    \ #contact-items(data.meta).join([ · ])
  ]
  #marker("header", "entry-end")
]

#render-sections(P, heading-fn, entry-fn, bullet-marker: [◦])
#doc-marker(P)
