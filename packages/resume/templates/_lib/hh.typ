// Headhunter template contract helpers (SPEC §9.3).
// A template reads `data.json` (the ResumeAST converted by astToTemplateData) and `sys.inputs` (layout params),
// wraps every entry in block(breakable: false), keeps headings with their next block, and emits <hh-pos>
// position markers that the fit engine reads with `typst query`.

#let data = json("data.json")

#let inp(key, default) = sys.inputs.at(key, default: default)

/// Layout params with template defaults; the fitter overrides them through --input.
#let params(font_size: 10.5, leading: 0.55, margin: 0.75, spacing: 1.0) = (
  font_size: float(inp("font_size", str(font_size))) * 1pt,
  leading: float(inp("leading", str(leading))) * 1em,
  margin: float(inp("margin", str(margin))) * 1in,
  spacing: float(inp("spacing_scale", str(spacing))),
  paper: inp("paper", "a4"),
)

/// Renders converted RMD inline markup (already escaped by the converter).
#let mk(s) = if s == none or s == "" { [] } else { eval(s, mode: "markup") }

/// A position marker for the fit engine.
#let marker(id, kind) = context [#metadata((
  id: id,
  kind: kind,
  page: here().page(),
  x: here().position().x.pt(),
  y: here().position().y.pt(),
))<hh-pos>]

/// Document-level marker: page count and page geometry.
#let doc-marker(P) = context [#metadata((
  id: "doc",
  kind: "doc",
  pages: counter(page).final().first(),
  width: page.width.pt(),
  height: page.height.pt(),
  margin: P.margin.to-absolute().pt(),
  font_size: P.font_size.pt(),
  leading: P.leading.to-absolute().pt(),
))<hh-pos>]

/// Vertical gap scaled by the density param.
#let gap(P, n) = v(n * P.spacing * P.font_size)

/// Contact line items as plain text (links shown as their URL text so ATS can read them).
#let contact-items(meta) = {
  let c = meta.contact
  let items = ()
  if c.email != none { items.push(link("mailto:" + c.email, c.email)) }
  if c.phone != none { items.push(c.phone) }
  if c.location != none { items.push(c.location) }
  for l in c.links {
    let shown = l.url.replace("https://", "").replace("http://", "").trim("/", at: end)
    items.push(link(l.url, shown))
  }
  // Each item stays on one line; the row wraps between items, never inside a URL.
  items.map(it => box(it))
}

/// Contact items packed onto as few lines as fit, with `sep` only between items on the same line, so a wrapped
/// row never ends or starts with a dangling separator.
#let contact-line(items, sep: [#h(0.6em)|#h(0.6em)]) = layout(size => {
  let lines = ()
  let cur = ()
  let w = 0pt
  let sw = measure(sep).width
  for it in items {
    let iw = measure(it).width
    if cur.len() > 0 and w + sw + iw > size.width {
      lines.push(cur)
      cur = ()
      w = 0pt
    }
    w = if cur.len() == 0 { iw } else { w + sw + iw }
    cur.push(it)
  }
  if cur.len() > 0 { lines.push(cur) }
  lines.map(l => l.join(sep)).join(linebreak())
})

/// Generic block renderer shared by templates. `entry-fn`, `heading-fn` and `bullet-marker` customize the look.
#let render-sections(
  P,
  heading-fn,
  entry-fn,
  bullet-marker: [•],
  bullet-width: 0.9em,
  bullet-gap: 0.32,
  par-gap: 0.35,
  heading-above: 1.0,
  heading-below: 0.3,
) = {
  let hblock(id, title, body: none) = block(
    breakable: false,
    sticky: body == none,
    width: 100%,
    above: heading-above * P.spacing * P.font_size,
    below: if body == none { heading-below * P.spacing * P.font_size } else { 0pt },
  )[
    #marker(id, "section-start")
    #heading-fn(title)
    #if body != none { v(heading-below * P.spacing * P.font_size, weak: false); body }
  ]
  for s in data.sections {
    let first = true
    for (i, b) in s.blocks.enumerate() {
      // The heading travels with the first block: one unbreakable unit for entries, sticky otherwise.
      if b.type == "entry" {
        if i == 0 { hblock(s.id, s.title, body: entry-fn(b, first: true)) } else { entry-fn(b) }
      } else {
        if i == 0 { hblock(s.id, s.title) }
        if b.type == "paragraph" {
          block(breakable: false, width: 100%)[
            #marker(b.id, "entry-start")
            #mk(b.text)
            #marker(b.id, "entry-end")
          ]
          gap(P, par-gap)
        } else if b.type == "bullets" {
          for it in b.items {
            block(breakable: false, width: 100%, above: 0pt, below: bullet-gap * P.spacing * P.font_size)[
              #marker(it.id, "entry-start")
              #grid(columns: (bullet-width, 1fr), bullet-marker, [#marker(it.id, "bullet-start")#mk(it.text)#marker(it.id, "bullet-end")])
              #marker(it.id, "entry-end")
            ]
          }
          gap(P, par-gap)
        } else if b.type == "raw" {
          block(breakable: false, width: 100%)[
            #marker(b.id, "entry-start")
            #eval(b.code, mode: "markup")
            #marker(b.id, "entry-end")
          ]
        }
      }
      first = false
    }
    if s.blocks.len() == 0 { hblock(s.id, s.title) }
    marker(s.id, "section-end")
  }
}

/// Standard bullets list for entries (each bullet carries start/end markers for line counting).
/// `first-gap` is the space between the entry's header lines and its first bullet (defaults to `gap`).
#let entry-bullets(P, bullets, bullet-marker: [•], bullet-width: 0.9em, gap: 0.28, first-gap: none) = {
  for (i, bl) in bullets.enumerate() {
    let g = if i == 0 and first-gap != none { first-gap } else { gap }
    block(above: g * P.spacing * P.font_size, below: 0pt, width: 100%)[
      #grid(columns: (bullet-width, 1fr), bullet-marker, [#marker(bl.id, "bullet-start")#mk(bl.text)#marker(bl.id, "bullet-end")])
    ]
  }
}

/// The entry's dates, falling back to the whole `::` line for data written before `when` existed.
#let entry-when(e) = if e.at("when", default: none) != none { e.when } else if e.at("where", default: none) == none { e.meta } else { none }
#let entry-where(e) = e.at("where", default: none)
