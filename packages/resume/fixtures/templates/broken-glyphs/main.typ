// Seeded lint fixture: draws bullet text as vector paths inside an SVG image (like a font with broken glyph
// mapping or text rendered as an image). The PDF looks right, but the text is not extractable.
#import "hh.typ": *

#let P = params(font_size: 10.5, leading: 0.55, margin: 0.75)
#set page(paper: P.paper, margin: P.margin)
#set text(font: "Inter", size: P.font_size)
#show "fi": "ﬁ"
#show "fl": "ﬂ"
#show "ff": "ﬀ"

#let as-image(s) = {
  let esc = s.replace("&", "&amp;").replace("<", "&lt;")
  let svg = "<svg xmlns='http://www.w3.org/2000/svg' width='520' height='14'><text x='0' y='11' font-family='Inter' font-size='10'>" + esc + "</text></svg>"
  image(bytes(svg), format: "svg", width: 100%)
}

#let heading-fn(title) = text(weight: "bold", upper(title))
#let entry-fn(e, first: false) = block(breakable: false, width: 100%)[
  #marker(e.id, "entry-start")
  *#mk(e.title)*#if e.org != none [, #mk(e.org)]
  #for bl in e.bullets [#marker(bl.id, "bullet-start")#as-image(bl.text.replace("\\", ""))#marker(bl.id, "bullet-end")]
  #marker(e.id, "entry-end")
]

#text(size: 18pt, weight: "bold", data.meta.name) \
#contact-items(data.meta).join(" | ")

#render-sections(P, heading-fn, entry-fn)
#doc-marker(P)
