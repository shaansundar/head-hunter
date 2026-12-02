// ats-plain: single column, one sans font, standard headings, no color. Safe for every ATS parser.
// Each entry is two lines: title and dates, then organisation and place, with a clear gap between entries.
#import "hh.typ": *

#let P = params(font_size: 10.5, leading: 0.62, margin: 0.75)
#set document(title: data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("Inter", "Source Sans 3"), size: P.font_size, lang: "en", hyphenate: false)
#set par(leading: P.leading, justify: false, spacing: P.leading)

#let muted = luma(70)

#let heading-fn(title) = stack(
  spacing: 0.3em,
  text(size: P.font_size * 1.05, weight: "bold", tracking: 0.04em, upper(title)),
  line(length: 100%, stroke: 0.6pt),
)

#let entry-fn(e, first: false) = block(
  breakable: false,
  width: 100%,
  above: if first { 0pt } else { 1.25 * P.spacing * P.font_size },
  below: 0pt,
)[
  #marker(e.id, "entry-start")
  #let when = entry-when(e)
  #let where = entry-where(e)
  #grid(
    columns: (1fr, auto),
    column-gutter: 1.2em,
    row-gutter: P.leading,
    text(weight: "bold", mk(e.title)), align(right, if when != none { mk(when) }),
    ..if e.org != none or where != none {
      (
        text(fill: muted)[#if e.org != none { mk(e.org) }#if e.org != none and where != none [ · ]#if where != none { mk(where) }],
        [],
      )
    },
  )
  #for p in e.body [#block(above: 0.35 * P.spacing * P.font_size, below: 0pt, mk(p))]
  #entry-bullets(P, e.bullets, gap: 0.78, first-gap: 0.72)
  #marker(e.id, "entry-end")
]

#block(breakable: false, below: 0pt)[
  #marker("header", "entry-start")
  #text(size: P.font_size * 2, weight: "bold", data.meta.name)
  #if data.meta.headline != none {
    block(above: 0.65em, below: 0pt, text(size: P.font_size * 1.05, data.meta.headline))
  }
  #block(above: 0.5em, below: 0pt, text(size: P.font_size * 0.95, contact-line(contact-items(data.meta))))
  #marker("header", "entry-end")
]

#render-sections(P, heading-fn, entry-fn, bullet-gap: 0.78, par-gap: 0.2, heading-above: 1.6, heading-below: 0.6)
#doc-marker(P)
