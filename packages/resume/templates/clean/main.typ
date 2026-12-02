// clean: light single column modelled on the owner's own resume. The company leads each experience entry with
// the role beneath it in a quieter tone; headings are sentence case and underlined; items carry no bullet glyph
// and are separated by space instead. One sans font, no columns or icons, so ATS parsers read it in order.
#import "hh.typ": *

#let P = params(font_size: 10.5, leading: 0.65, margin: 0.75)
#set document(title: data.meta.name, author: data.meta.name)
#set page(paper: P.paper, margin: P.margin)
#set text(font: ("Inter", "Source Sans 3"), size: P.font_size, lang: "en", hyphenate: false, fill: rgb("#1a1a1a"))
#set par(leading: P.leading, justify: false, spacing: P.leading)

#let quiet = rgb("#5c5c5c")
#let small = P.font_size * 0.92

#let heading-fn(title) = text(
  size: P.font_size * 1.08,
  weight: "medium",
  underline(offset: 3pt, stroke: 0.6pt, title),
)

// Experience leads with the company; projects, education and the rest lead with their own title.
#let org-first(e) = e.org != none and (e.section.contains("exp") or e.section.contains("work") or e.section.contains("employ"))

#let entry-fn(e, first: false) = block(
  breakable: false,
  width: 100%,
  above: if first { 0pt } else { 1.6 * P.spacing * P.font_size },
  below: 0pt,
)[
  #marker(e.id, "entry-start")
  #let when = entry-when(e)
  #let where = entry-where(e)
  #let (lead, sub) = if org-first(e) { (e.org, e.title) } else { (e.title, e.org) }
  #grid(
    columns: (1fr, auto),
    column-gutter: 1.2em,
    row-gutter: 0.55 * P.font_size,
    text(size: P.font_size * 1.08, weight: "medium", mk(lead)),
    align(right + bottom, text(size: small, fill: quiet, if when != none { mk(when) })),
    ..if sub != none or where != none {
      (
        text(size: small, fill: quiet, if sub != none { mk(sub) }),
        align(right, text(size: small, fill: quiet, if where != none { mk(where) })),
      )
    },
  )
  #for p in e.body [#block(above: 0.5 * P.spacing * P.font_size, below: 0pt, mk(p))]
  #entry-bullets(P, e.bullets, bullet-marker: [], bullet-width: 0pt, gap: 0.95, first-gap: 1.0)
  #marker(e.id, "entry-end")
]

#block(breakable: false, below: 0pt)[
  #marker("header", "entry-start")
  #text(size: P.font_size * 2.1, data.meta.name)
  #if data.meta.headline != none {
    block(above: 0.85em, below: 0pt, text(size: P.font_size * 1.0, data.meta.headline))
  }
  #block(above: 0.9em, below: 0pt, text(size: small, contact-line(contact-items(data.meta), sep: h(1.6em))))
  #marker("header", "entry-end")
]

#render-sections(
  P,
  heading-fn,
  entry-fn,
  bullet-marker: [],
  bullet-width: 0pt,
  bullet-gap: 0.95,
  par-gap: 0.2,
  heading-above: 1.9,
  heading-below: 0.9,
)
#doc-marker(P)
