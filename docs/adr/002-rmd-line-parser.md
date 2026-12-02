# ADR 002: A line-oriented RMD parser instead of remark

- Status: accepted (2026-11-30, Phase 3)
- Context: PLAN Phase 3 suggested remark plus front-matter and attribute plugins for the RMD dialect (SPEC §9.2).

## Decision

`packages/resume/src/rmd/parse.ts` is a small, line-oriented parser for exactly the RMD dialect: YAML front matter, `##` sections, `### Title | Org` entries, `::` meta lines, `-` bullets, paragraphs, fenced ```` ```typst ```` raw blocks, and trailing `{#id key=value}` attributes. Inline markup (`**bold**`, `*italic*`, `[text](url)`) is converted by `inlineToTypst`, which escapes everything else.

## Why

- The dialect is deliberately narrow; a full CommonMark AST would have to be mapped back down to it, and every Markdown construct outside the dialect would need an explicit rejection path.
- Round-trip stability matters (stable IDs, ID-aligned diffs and 3-way merges). A purpose-built parser plus serializer gives `parse(serialize(ast)) == ast`, which the tests assert.
- It runs unchanged in the browser (outline pane) and on the server, with only `yaml` and `zod` as dependencies.

## Consequences

- Markdown outside the dialect (tables, nested lists, headings other than `##`/`###`) is treated as paragraph text or reported as a warning, not rendered.
