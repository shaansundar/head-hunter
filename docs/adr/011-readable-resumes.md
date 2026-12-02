# ADR 011: Readable resumes before fitted ones

- Status: accepted
- Date: 2026-12-02
- Context: SPEC §9.3, §9.5, §9.6, §9.8; ADR 003 (deterministic truth rules)

## Context

The owner's compiled resumes had too little white space and were hard to read. The cause was the fit ladder:
- **The master was squeezed and still failed.** It was set to 1 page, so the fitter took it to the bottom of every step: 0.5 in margins, 10 pt type and 85% spacing. It still didn't fit, so the master was `fit_failed`.
- **The first tailored resume was squeezed too.** The first tier-A package was approved at those same minimum settings.
- **The template itself was tight.** In `ats-plain`, roles had almost no space between them. Gaps between bullets were smaller than the line spacing inside a bullet. A wrapped contact line left a separator dangling at the end of the line.

At a readable size, the master holds 3 to 4 pages of content: a long run of roles, project write-ups, education and certifications. Only job resumes are ever sent.

When asked, the owner chose:
- **Page budgets.** Master and track masters have no page limit. Job resumes stay at 1 page.
- **Look.** Both: fix the spacing in `ats-plain`, and add a template modelled on the owner's own resume.
- **Fitting.** Cut content and barely shrink. The floors are 0.7 in margins and 10.5 pt type. After a small spacing tweak, the lowest-priority bullets go.
- **The approved package.** Rebuild it at the new size and ask for approval again.

## Decision

1. **Readability floors** (`READABLE` in `fit.ts`).
   - The ladder may:
     - tighten spacing to 92% of the template's own;
     - lower type to 10.5 pt;
     - lower margins to 0.7 in.
   - It never goes past any of these.
   - A template whose own defaults sit below a floor keeps its defaults and is never shrunk. Only `compact` does: it is dense by design and must be picked deliberately.
   - Past the floors, the content has to change. For a job resume, the Tailor reads `fit_failed` from `compile_and_fit` and cuts bullets with patch ops: the lowest-`prio` bullets first, older roles first, and never a must-have. The cuts show in the fork's diff, and the Truth Auditor sees the result.
2. **Page budgets by kind** (`pageBudgetFor`).
   - Master and track masters have no limit (`pageBudget: null`). They render at the template's own size on as many pages as they need, and their front matter budget is ignored.
   - `forkDocument` gives every job fork `page_budget: 1`.
   - Studio shows "N pages, no limit" for masters.
3. **Templates.**
   - `ats-plain` keeps its single column and gains room:
     - 0.75 in margins, 10.5 pt type, 0.62 em leading;
     - each entry is title and dates, then company and place in a quieter grey;
     - a 1.25 em gap between entries;
     - every gap between bullets is larger than the line spacing inside a bullet.
   - The new `clean` template is modelled on the owner's original resume:
     - experience entries lead with the company and put the role beneath;
     - dates and place sit on the right, in grey;
     - headings are sentence case and underlined;
     - items carry no bullet glyph and are separated by space;
     - the name is in regular weight.
   - Both use Inter and are ATS-safe.
4. **Template data.**
   - Entries now carry `where` and `when`. The `::` line is split at its last ` · ` part when that part has a year or "Present".
   - Entries also carry `section`, so a template can treat experience differently.
   - `meta` stays, so existing templates keep working.
   - `contact-line` packs contact items onto as few lines as fit, with separators only between items on the same line.
5. **ATS lint.** An entry's title and organisation form one header, and the reading-order check accepts them in either order. The check exists to catch multi-column layouts, not a company-first header.
6. **Whole entries and sections can be cut.**
   - The first rebuild showed that dropping bullets is not enough. With every bullet gone, the header, summary, every role, education row, skills, certifications and project title still ran past one page at the readable size. The old ladder had hidden this by shrinking.
   - The Tailor gains `drop_entry` (a project, a school-level education row, an old short role) and `drop_section` (projects, certifications). Both refuse locked items. Experience, education and the summary can be trimmed but never removed, and a section emptied by `drop_entry` goes with it.
   - The prompt orders the cuts: low-priority bullets first, then entries that add little for the role, then shorter wording. Roles from the last five years and roles the must-haves rely on stay.
   - Removing content adds no claim, so the truth rules are untouched. The drops show in the fork's diff, and the master keeps everything.
7. **Rebuilding before applying.** `approved → packaging` is a new application transition, reached only through `repackageApplication` (`hh repackage <id>`). It is refused while an apply job is queued or running, and refused past submission. The package job runs again on the existing job fork, and a fresh approval follows. The first approved package was rebuilt this way.
8. **No stale layouts.**
   - A compilation's cache key includes a hash of the template's files and `hh.typ`, plus a fit-rules version.
   - `syncTemplates` clears a gallery preview when its template's hash changes.

## Consequences

- A sent resume is never below 10.5 pt or 0.7 in, except on `compact` if the owner picks it. More resumes reach `fit_failed` at the deterministic stage, so the Tailor trims more often. That costs a few extra tool calls per package and no new model call.
- Master and track-master PDFs can run to 3 or 4 pages. They are working copies, and Studio no longer flags them as over budget.
- Job forks made before this change keep their revisions. Their next compile uses the new rules, because the cache key changed.
- Applying (SPEC §10) is unchanged, and so are truth rules, locks and the gateway.
