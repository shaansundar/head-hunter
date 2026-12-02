# Headhunter: Implementation Plan

This plan builds [`SPEC.md`](./SPEC.md) in 12 phases and 5 milestones. Each phase ends in something you can demo, with acceptance criteria to check before moving on. Section references such as "§9.5" point into SPEC.md.

## How to execute this plan (for Claude Code sessions)

1. **Work one phase at a time, in order**, unless the dependency graph below says phases can run in parallel. At the start of a phase, re-read the SPEC sections it cites.
2. **Tick the checkboxes in this file** as tasks land, so the next session can see progress. If you change the design, update SPEC.md in the same change and note it in `docs/adr/NNN-title.md`.
3. **Definition of done for a task**: code, tests, and `pnpm check` (typecheck, lint, unit tests) green. For a phase: every acceptance criterion demonstrated, with how it was checked written under the phase as "Verified:".
4. **No real side effects during development.** `HH_DRY_RUN=true` stays on until Phase 8's acceptance and the user's explicit go-ahead. Tests never submit real applications, never send to anyone but the user's own email, and never write to LinkedIn.
5. **Use the claude-api skill** whenever writing Anthropic SDK code. Don't write SDK calls from memory (SPEC §16.2).
6. **Keep `CLAUDE.md` accurate**: when a command, package or invariant changes, update it in the same change.
7. Ask the user before anything outward-facing (first real application, first real outreach, turning on autopilot).

## Milestones

| Milestone | After phase | What the user can do |
|---|---|---|
| **M1: "It knows me"** | 3 | Upload a resume, do the interview, see the master profile, and edit and compile a resume that never breaks, in the Studio |
| **M2: "It finds and ranks"** | 5 | See tracks they approved and a ranked, eligibility-filtered pipeline of real postings |
| **M3: "First application"** | 8 | Approve a package from the inbox or Telegram. It submits on Greenhouse, Lever or Ashby, and the application is confirmed from email |
| **M4: "It reaches out"** | 9 | Hiring managers found, outreach approved and sent on LinkedIn and email, follow-ups and replies tracked |
| **M5: "Autopilot"** | 11 | Runs unattended under launchd with the Supervisor, a daily digest, and graduated autopilot channels |

## Dependency graph

```
P0 ─► P1 ─┬─► P2 ─► P3 ─► P4 ─┐
          │                   ├─► P7 ─► P8 ─► P9 ─► P10 ─► P11
          ├─► P5 (sources) ───┤
          └─► P6 (approvals/notify/gmail)
```
P5's connectors and P6 can be built in parallel with P2–P4 once P1 is done. P5's *scoring* needs the tracks from P4.

---

## Phase 0: Foundations [size: M]
**Goal**: a monorepo that builds, with the database, queue, web shell, worker shell and CLI in place.

- [x] `git init`, `.gitignore` (node_modules, `.next`, `.env*.local`, `data/`, `graft/.cache`), `.nvmrc` (Node 24), `.editorconfig`
- [x] pnpm workspace plus Turborepo: `apps/{web,worker,cli}`, `packages/{core,db,llm,agents,browser,sources,resume,integrations}`, named `@hh/*`
- [x] TypeScript strict base config (`tsconfig.base.json`), project references or path aliases; Biome for lint and format
- [x] `docker-compose.yml`: Postgres 17 on `127.0.0.1:5442`, named volume. Scripts `pnpm db:up` and `pnpm db:down`
- [x] `packages/db`: Drizzle setup, `drizzle.config.ts`, first migration with `settings`, `action_log`, `agent_runs`, `agent_steps`, `artifacts`, `notifications`, `human_tasks`, `approvals`. Scripts `db:generate`, `db:migrate`, `db:studio`
- [x] `packages/core`: config loader (zod-validated env plus `settings` table with defaults from SPEC §6.5 and §7.4), ULID IDs, logger (pino to `~/.headhunter/logs`), `HH_DATA_DIR` resolution, timezone helpers (Asia/Kolkata)
- [x] **ActionGateway skeleton** (`packages/core/src/gateway/`): action types, the ordered policy checks (kill switch, mode, approval, caps, quiet hours, idempotency, dry-run), and an `action_log` writer. Unit tests for every branch
- [x] `apps/worker`: pg-boss bootstrap, queue registry, cron registration, graceful shutdown, a `health.check` job
- [x] `apps/web`: Next.js App Router, Tailwind, shadcn/ui, layout with sidebar (all SPEC §13 pages as stubs), SSE endpoint fed by Postgres LISTEN/NOTIFY, bound to 127.0.0.1:3737
- [x] `apps/cli` (`hh`): commander-based. `hh doctor` checks Node, Docker/Postgres, typst, poppler, Chrome, Keychain access and env. `hh pause` / `hh resume`
- [x] `packages/integrations/keychain`: get, set and delete through `@napi-rs/keyring`, with env override
- [x] Root scripts: `dev`, `dev:web`, `dev:worker`, `build`, `check`, `test`, `e2e`, `eval`, `hh`
- [x] Vitest workspace config and a Playwright Test config (empty suites)

**Acceptance**
- `pnpm i && pnpm db:up && pnpm db:migrate && pnpm dev` starts web and worker. The dashboard loads at 127.0.0.1:3737. The worker logs a `health.check` run every minute.
- `pnpm hh doctor` reports every dependency with pass/fail and install hints.
- Toggling `hh pause` shows up live in the dashboard header over SSE.
- `pnpm check` passes. The gateway tests cover all policy branches.

**Verified:** 2026-11-30. `pnpm check` green (typecheck across 11 packages, Biome, 28 Vitest tests including Postgres integration tests). The gateway unit tests cover every policy branch (pause, breaker, off/draft, approval missing/invalid/expired, autopilot eligibility, daily/weekly/company/pacing/domain/thread/per-call/budget caps, quiet hours incl. recipient TZ, idempotency, definite vs uncertain failure, dry-run namespace). `pnpm db:up && pnpm db:migrate && pnpm dev` starts web (200 on /) and worker; `pgboss.job` and `~/.headhunter/logs/worker.log` show `health.check` every minute (cron in Asia/Kolkata, missed runs skipped). `pnpm hh doctor` reports Node, Docker, Postgres, typst, poppler, Chrome, Keychain, data dir, dry-run and API key with hints. `pnpm e2e` (Playwright, real Chrome): all §13 pages render and `hh pause`/`hh resume` flip the header live over SSE. Docker runs via Colima on this Mac (`docker compose` plugin absent, so scripts fall back to `docker-compose`).

## Phase 1: Agent runtime and observability [size: M]
**Goal**: any agent can be defined in a few lines, is traced, costed and budgeted, and can be inspected in the dashboard. (SPEC §16)

- [x] `packages/llm`: Anthropic client factory, price table, usage-to-cost, budget guard (per run, day, agent), typed error-retry policy
- [x] `defineAgent` / `runAgent` on the SDK tool runner (`client.beta.messages.toolRunner`, `betaZodTool`), with the `submit_result` strict-tool pattern for structured outputs and `messages.parse` + `zodOutputFormat` for tool-less calls
- [x] Refusal handling (`stop_reason === "refusal"`) and server-side fallbacks on interactive calls
- [x] Prompt loader: `packages/agents/prompts/*.md` with a content hash as `prompt_version`. The caching layout from SPEC §16.4 (stable tools and system, candidate-context block, task block) with `cache_control` breakpoints
- [x] **Suspendable manual loop** for `ask_user`-style agents: persist the conversation (append-only, raw content blocks) and the pending `tool_use`; resume on answer
- [x] Message Batches helper: submit, poll and fetch results keyed by `custom_id`, with an `llm_batches` table
- [x] Context-editing option (`clear_tool_uses_20250919`) for long tool loops
- [x] Tracing: an `agent_steps` row per LLM call and per tool call (inputs truncated, tokens, ms). SSE events for live runs
- [x] Dashboard **Runs** page: list, filters and a step-trace viewer with token and cost totals; **Settings → Models**: model and effort per agent
- [x] `pnpm hh run <agent> --input file.json [--dry-run]` for ad-hoc runs
- [x] Eval harness skeleton: `pnpm eval <agent>` runs `fixtures/evals/<agent>/*.json` and prints a score table

**Acceptance**
- A toy agent with two tools runs from the CLI. Its trace shows in Runs with correct token and cost totals, and `cache_read_input_tokens > 0` on the second run.
- Exceeding `maxCostUsd` stops the run cleanly with status `budget_exceeded`.
- A suspended `ask_user` run resumes correctly after the answer is posted through the API.

**Verified:** 2026-11-30, against a scripted Anthropic transport (`packages/llm/src/testing/mock-anthropic.ts`: the real SDK runs, only `fetch` is faked). `packages/llm/src/runtime.int.test.ts` (12 tests, Postgres): a two-tool toy agent runs on `client.beta.messages.toolRunner` (stateless, `thread: false`); `agent_steps` holds llm_call/tool_call/tool_result/note rows; `agent_runs` token and cost totals match the price table to 1e-8; the request carries `output_config.effort`, `fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta, the cache layout (system breakpoint, candidate-context breakpoint, uncached task), a strict `submit_result`, and no `tool_choice`. `maxCostUsd` stops a run as `budget_exceeded`, the daily cap blocks new runs, a refusal ends as `refused`, end_turn without a result is nudged, an invalid result goes back as a tool error, streaming works, context editing sends `clear_tool_uses_20250919`, a suspended `ask_user` run stores the assistant turn verbatim (thinking + signature) and resumes with the answer, `messages.parse` extraction works, and Message Batches are polled and handled by `custom_id`. `pnpm hh run toy --json … --dry-run` runs end to end and the run (with its error) shows in Runs and the run detail trace; Settings → Models saves model/effort per agent. **Pending the owner's Anthropic API key:** the live toy run and `cache_read_input_tokens > 0` on the second live run (`pnpm eval toy` is ready, fixtures in `fixtures/evals/toy`).

## Phase 2: Career intake [size: L]
**Goal**: the system knows the candidate. (SPEC §7.1, §7.2, §7.4; agents A1 and A2)

- [x] Tables: `facts`, `question_bank`, `conversations`, `conversation_messages`. Zod schemas per fact kind, plus the `MasterProfile` view builder
- [x] **A1 Profile Builder**: PDF/DOCX upload (DOCX converted to text with mammoth, PDF sent as a `document` block), `MasterProfile` + facts + master RMD draft as output
- [x] Confirm-facts UI: a card per fact with accept, edit or reject, and provenance shown
- [x] **A2 Intake Interviewer** with `ask_user` widget specs (SPEC §7.2) and tools `save_fact`, `update_fact`, `set_preference`, `complete_section`. Sections: roles deep-dive, preferences and constraints, aspirations, logistics (including CTC, notice period, work authorization, EEO defaults)
- [x] Interview UI: chat plus the rendered widgets, section progress, resume-anywhere, "I'd rather explain"
- [x] Location policy editor (SPEC §7.4) prefilled with the intake decisions
- [x] Profile page: master profile view, facts browser (search, filter by kind and source, verified toggle), preferences, logistics, question bank
- [x] Optional importers: GitHub (public API, repos, languages); LinkedIn own-profile import is deferred to Phase 8's browser runtime and stubbed here
- [x] Evals: parse 3 fixture resumes and check field-level accuracy against hand labels

**Acceptance**
- Uploading the user's real resume gives a profile with ≥ 90% of fields filled after the confirm-facts pass.
- A full interview session can be paused and resumed. Every answer becomes a fact or preference with provenance.
- India logistics facts and location policy are stored and visible.

**Verified:** 2026-11-30. `packages/agents/src/phase2.int.test.ts` (scripted Anthropic transport + Postgres): A1 turns a fixture resume into unverified facts with provenance (quote, runId), dates normalized, achievements linked to their experience by ref, and a master RMD draft whose bullets carry `fact=` refs; re-import does not duplicate; fact edits supersede with history under the same ref; A2 suspends on `ask_user`, the answer posted through `POST /api/interview` is queued as `agent.resume`, and resuming records an interview fact (verified, with section provenance), a logistics key and the section state; the GitHub importer creates unverified project and skill facts. `e2e/profile.spec.ts` (real Chrome): confirm-facts accept/reject, the interview widget renders and posts its answer, the location policy editor is prefilled with the SPEC §7.4 decisions and validates, and the logistics tab lists the India fields (CTC, notice period, work authorization). The A1 eval (`pnpm eval profile_builder`, 3 fictional resumes with hand labels, field-level accuracy) and its grader are in place. **Pending the owner:** uploading their real resume with an API key to measure the ≥ 90% completeness after confirm-facts, and a live interview session.

## Phase 3: Resume Studio [size: L]
**Goal**: an editable, versioned resume system that always compiles and never breaks layout. (SPEC §9)

- [x] `packages/resume/rmd`: RMD parser (remark + front matter + `{#id k=v}` attributes + `::` meta) to `ResumeAST` (zod), a serializer back to RMD (round-trip tests), automatic ID assignment, the Typst-escaping converter
- [x] Template contract (SPEC §9.3) and **4 gallery templates**: `ats-plain`, `modern`, `compact`, `academic`. Bundled open fonts in `packages/resume/fonts`, plus `template.toml` (with `ats_safe`)
- [x] Compiler service: Typst CLI wrapper (temp dir, `--font-path`, `--input` params, timeout), `typst query` for `<hh-pos>` markers, PDF and PNG output into the artifacts store, compilation cache keyed by (revision, template, params hash)
- [x] **Fit engine**: checks and auto-fit ladder steps 1–3 (deterministic), the fit report schema, `fit_failed` handling. Step 4 (agent trim) is wired in Phase 7
- [x] **ATS lint**: `pdftotext` extraction, reading-order check, text-coverage check, contact and heading checks
- [x] Tables `resume_documents`, `resume_revisions`, `resume_templates`, `compilations`. Document tree (master, track, job, letter); revisions append-only; locks
- [x] Diff (ID-aligned plus word-level), push-hunk-to-parent, rebase (3-way merge on the AST by ID) with a conflict model. Unit tests on tricky merges
- [x] Studio UI: outline pane, CodeMirror 6 editor (RMD and Typst modes, fact-ID autocomplete, dimmed attributes), live preview through typst.ts WASM with a server-SVG fallback, fit status bar, template picker, diff view, history, export (PDF, RMD, zip)
- [x] **A14 Template Designer**: recreate the uploaded design. Render, compare (SSIM or pixelmatch) and critique by vision, up to 6 iterations, then into the gallery as `recreated` for approval
- [x] Master RMD from Phase 2 becomes the first `master` document

**Acceptance**
- Editing in the Studio updates the preview in under 500 ms for typical edits. The final PDF from the server matches the preview.
- A deliberately overlong resume with `page_budget: 1` is fixed by auto-fit (steps 1–3) or ends `fit_failed`. It never produces a 2-page PDF or a split entry. Covered by tests with fixture documents.
- ATS lint catches a seeded broken-glyph font and a two-column reading-order problem.
- The recreated template of the user's resume is visually close (similarity ≥ the agreed threshold) and the user approves it.
- Fork, edit, diff, push-to-master and rebase all work in the UI.

**Verified:** 2026-11-30. `packages/resume` tests (30 unit + integration): RMD parse/serialize round-trips exactly; IDs are assigned and de-duplicated; Typst escaping survives hostile text (`#`, `$`, `//`, `<>`, backslashes); all 4 gallery templates plus the letter template meet the contract (markers, no violations, lint coverage 100%, correct reading order); the ladder is bounded (min 10 pt, 9.5 pt on compact, min 0.5 in); a slightly overlong resume auto-fits onto 1 page, a hopeless one ends `fit_failed` with no step ever passing at more than 1 page and no PDF stored, and the trim hook (step 4) is honoured; lint catches the seeded broken-glyph template (text drawn as an image) and the seeded two-column reading-order template; ID-aligned diff, push-hunk-to-parent and 3-way rebase (field-level merges, edit/remove conflicts in both directions, resolution) pass; document tree, append-only revisions, agent locks (document and item) and the compile cache work against Postgres. `e2e/studio.spec.ts` (real Chrome, production build): live preview renders in about 50 ms server time (< 500 ms), save → compile with auto-fit + lint → PDF opens, RMD and Typst-zip export, and fork → edit → push to parent → rebase all work in the UI. A14 is tested with a scripted transport: it sees the original pages as images, compiles candidates, keeps the best (similarity 0.95+ for an exact recreation), caps at 6 compiles, and proposes the template in the gallery. Live preview is server SVG rather than typst.ts (ADR 001); the RMD parser is purpose-built (ADR 002). **Pending the owner:** recreating their own designed resume with an API key and approving it in the gallery.

**→ Milestone M1**

## Phase 4: Career Strategist and tracks [size: M]
**Goal**: pivot roles the user approves, each with its own resume master. (SPEC §7.3; A3)

- [x] `tracks` table. `RoleHypothesis` schema. **A3 Career Strategist** with the `market_stats` tool (reading the DB; returns zero until Phase 5) and web_search/web_fetch
- [x] Approval flow for `kind=track` (the generic approvals UI arrives in P6; a minimal approve/reject on the Tracks page for now)
- [x] On approval: create the track, fork the **track master resume** from the master, and store the search config
- [x] Tracks page: hypotheses with evidence and gaps, edit search terms, pause or retire, funnel placeholder
- [x] Weekly `strategy.weekly` cron (proposals only)

**Acceptance**
- After intake, A3 proposes 3–6 tracks with fact-cited reasoning, gaps and search configs. The user approves at least 3, and each gets a track master resume.

**Verified:** 2026-11-30. `packages/agents/src/phase4.int.test.ts` (scripted Anthropic transport + Postgres): A3 runs with `market_stats`, `list_tracks`, `web_search`/`web_fetch` (streaming, effort high, location policy in the cached context) and its 4 hypotheses become proposed tracks + `approval(kind=track)`; unknown fact refs are dropped from the evidence; approving 3 (one with an edited search) and rejecting 1 through `decideApproval` + the worker's `approval.apply` activates 3 tracks, each with a track master resume forked from the single master; applying twice is a no-op; weekly-mode "tune" recommendations become approvals that update the search when approved. `market_stats` counts postings from the system's own DB by region. `e2e/tracks.spec.ts` (real Chrome): a proposed track shows fact-cited reasoning, gaps and comp band; Approve in the UI → (worker step) → active with a "Track master resume" link that opens the fork in the Studio. `strategy.weekly` is scheduled (proposals only). **Pending the owner:** a live A3 run on their real profile and approving ≥ 3 tracks.

## Phase 5: Discovery and scoring [size: L]
**Goal**: a de-duplicated, filtered, ranked pipeline of real postings. (SPEC §8; A4 and A5)

- [x] Tables `companies`, `sources`, `job_postings`, `job_sightings`, `filter_results`, `matches`
- [x] `JobSource` interface plus connectors with recorded fixtures and contract tests: Greenhouse, Lever (US and EU), Ashby, SmartRecruiters, Workable, Recruitee, Personio, Workday CXS, RemoteOK, Remotive, Himalayas, Jobicy, WeWorkRemotely RSS, Arbeitnow, HN Who-is-hiring, LinkedIn guest jobs search. (Browser-based Naukri, Instahyre, Cutshort, Wellfound wait for Phase 8.)
- [x] `resolve_ats` (slug probing plus careers-page link detection) and **A4 Company Scout** per track
- [x] Normalization (titles, companies, locations alias table including Bengaluru variants, workplace, `remote_scope` phrase parser), fingerprinting, sighting merge, near-duplicate detection
- [x] Hard filters (SPEC §8.5) as pure functions with exhaustive tests, especially the location policy
- [x] **A5 Scorer**: `MatchScore` schema, nightly Message Batches flow (`scoring.batch.submit` / `.poll`), synchronous `job.score.now`, exemplars from verdicts, tiering
- [x] Schedules per source cadence (SPEC §8.2). Source health and auto-pause after repeated failures
- [x] Pipeline page (kanban and table), Job detail (posting, filters, eligibility, score breakdown), Companies page, verdict buttons with reason chips
- [x] Scorer eval: the user labels 50 postings in the UI, and agreement is reported

**Acceptance**
- A one-day sweep on real sources ingests postings from ≥ 8 sources with ≥ 98% dedupe precision (spot-check 50).
- Onsite or hybrid outside Bengaluru, and "US-only remote", are always filtered out (tests plus a spot-check).
- Tier-A matches look right to the user (agreement ≥ 70% on the first labelled set).

**Verified:** 2026-11-30. 16 HTTP connectors (Greenhouse, Lever US/EU, Ashby, SmartRecruiters, Workable, Recruitee, Personio, Workday CXS (curl transport: Workday rejects Node's TLS fingerprint), RemoteOK, Remotive, Himalayas, Jobicy, WWR RSS, Arbeitnow, HN Who-is-hiring, LinkedIn guest search) pass contract tests against real payloads recorded in `fixtures/postings/` (`scripts/record-fixtures.ts`). 38 normalization/filter unit tests cover the Bengaluru alias table, remote-scope phrases, titles, salary, fingerprints and every hard filter. **Real sweep** (`pnpm hh sources:sweep --limit 60` on the dev DB): 650 sightings from **15 sources** → 636 postings; every one of the 13 merged postings is a true duplicate (100% precision; the spot check first found 2 false-merge bugs, now fixed and tested: team suffixes after " - " were stripped, and seniority was missing from the fingerprint); **0** onsite/hybrid postings outside Bengaluru and **0** India-excluding remote postings passed the filters. `phase5.int.test.ts`: ATS + board sightings merge with the ATS sighting canonical; a sweep creates pending matches for active tracks and closes postings that disappear; a source auto-pauses after 5 failures; nightly scoring goes through Message Batches keyed by `custom_id` (no `fallbacks`, 1 h cache on the candidate context) and tiers A/B/C; a refused batch result is re-scored synchronously (with fallbacks); ineligible ⇒ tier C; verdicts feed exemplars after the cache breakpoint and the agreement metric. `e2e/pipeline.spec.ts`: kanban lanes by tier, drag-to-Approved records a verdict, table filters, job detail score breakdown and reason chips, companies + source health. **Pending the owner:** labelling 50 postings in the UI with live scoring (agreement ≥ 70%, `pnpm eval scorer`); browser-based Naukri/Instahyre/Cutshort/Wellfound wait for Phase 8.

**→ Milestone M2**

## Phase 6: Approvals, notifications and Gmail [size: L]
**Goal**: the human-in-the-loop surfaces and the mailbox. (SPEC §6.4, §6.6, §12, §14)

- [x] Generic approvals engine: frozen payload snapshot, approve, edit or reject with reasons, expiry, and an `approval_id` check inside the gateway
- [x] **Inbox** page: approvals, questions, human tasks; keyboard shortcuts; bulk approve tier A
- [x] Human tasks: create, notify, resolve and expire. Resolving resumes the blocked job
- [x] **Telegram bot** (grammY, long polling): chat-ID lock, approval cards with inline buttons, ForceReply for questions, commands `/status /today /pause /resume /caps /pending`. Setup with `hh telegram:link`
- [x] **Gmail**: `hh gmail:auth` (Desktop OAuth loopback; tokens in Keychain; production-status warning in doctor), History-API sync, labels, sending through the gateway (RFC 2822, threading), `read_otp_email` helper
- [x] `emails` table plus **A12 Inbox Triage** (taxonomy, entity linking, extraction of OTPs and interview times)
- [x] Daily digest (08:30 IST) by Gmail to self, plus the Telegram summary
- [x] Mission Control page: caps meters, spend, queue and agent status, alerts, kill switch

**Acceptance**
- A test approval can be approved from Telegram and the dashboard updates live, and the other way round.
- Gmail sync picks up a test email within 5 minutes, classifies it, and links it. A sent test email (to self, dry-run off just for this) threads correctly.
- The digest arrives with real pipeline numbers.

**Verified:** 2026-11-30. `pnpm check` green (typecheck, Biome, 170 tests incl. integration on `headhunter_test`); `pnpm e2e` 18/18 on a production build. Approvals: frozen snapshot, entity-bound `approval_id` check in the gateway (core test), dashboard/Telegram decisions, reason chips, edits, expiry (`phase6.int.test.ts`). Telegram ⇄ dashboard both ways (`apps/worker/src/telegram.int.test.ts`): a card from the `notify` job, an Approve tap updates the approval and reaches the SSE stream; a dashboard decision strips the card's buttons and posts the outcome; skip-company blocklists; chat-ID lock, commands, chips and ForceReply routing (`telegram.test.ts`, grammY with a captured transport). Gmail with `FakeGmail`: History-API incremental sync, idempotent storage, scope filter, threaded reply (In-Reply-To/References + threadId), OTP reader, labels; found and fixed a double-send risk (a local insert failing after a successful send freed the idempotency key; post-send recording is now non-fatal). A12 triage: classification, posting link from the pursuit list, effects hook, high-priority alert, recruiter lead; 12-case golden set in `fixtures/evals/inbox_triage`. Digest: real numbers from the tables, dry-run by default, live self-email sent once per day (idempotent), Telegram summary; `pnpm hh digest` runs on the dev DB. Inbox and Mission Control e2e: j/k/a/r/e shortcuts, bulk tier A, task answers, cap meters, alerts, kill switch. Worker boot smoke: all Phase 6 queues registered, crons scheduled, clean drain. **Pending the owner:** `hh telegram:link` with a BotFather token, `hh gmail:auth` with a Desktop OAuth client (consent screen "In production"), then the live acceptance runs (Telegram approve round-trip, a test email to self within 5 min, the 08:30 digest) and `pnpm eval inbox_triage` with an API key.

## Phase 7: Packaging [size: M]
**Goal**: truthful, fitted, tailored packages waiting for approval. (SPEC §9.8, §10.2; A6, A7, A8)

- [x] **A6 Researcher**: `ResearchBrief` schema, `research_briefs` table, caching per company
- [x] **A7 Tailor**: AST patch operations (`reorder`, `rewrite_bullet`, `add_bullet_from_fact`, `drop_bullet`, `edit_summary`, `reorder_skills`); job fork creation; `compile_and_fit` including **auto-fit step 4 (agent trim)**; per-ATS template routing; cover letter as a `letter` document
- [x] **A8 Truth Auditor**: `AuditReport`, a loop back to the Tailor (at most 2), `needs_human` on failure
- [x] Answer set builder: fetch the form questions where possible (Greenhouse, Lever and Ashby expose question schemas in their posting APIs; others discovered at apply time), answer from facts, then the question bank, then generation plus audit. Low confidence becomes a question
- [x] Style notes from user edits, summarized and injected into prompts
- [x] `package.build` queue for tier A (automatic) and tier B (on request). Creates `approval(kind=application)` with the full package and posts the Telegram card with the PDF
- [x] Evals: fabrication traps (seeded "tempting" keywords the candidate lacks) must yield 0 shipped unsupported claims; 100% fit pass on 20 real postings

**Acceptance**
- For 10 real tier-A postings, packages appear in the inbox with a tailored resume (diff against the track master), a letter where needed, and answers. All pass fit and audit, and the user judges ≥ 8 of 10 "would send" with only light edits.

**Verified:** 2026-11-30. `pnpm check` green (188 tests); `pnpm e2e` 19/19. Migration 0005 (`research_briefs`, `applications`, `application_events`). Patch engine (`patch.test.ts`): reorder/rewrite/add-from-fact/drop/summary/skills ops, unknown facts and locked nodes rejected, skills never added, RMD round-trip. Rule audit (`audit-rules.test.ts`, ADR 003): tempting keywords, inflated numbers, unknown facts, added skills, title changes, letter paragraphs. Form questions parsed from **live-recorded** Greenhouse (`?questions=true`), Lever (apply-page templates) and Ashby (`ApiJobPosting`) payloads (`questions.test.ts`). Full pipeline with real Typst compiles and a routed scripted model (`phase7.int.test.ts`): research → job fork → Tailor (read/patch/compile) → audit → answers from the real GitLab Greenhouse form (profile/EEO/logistics/drafted; the two legal attestations became human tasks, answering them filled the question bank and created the approval with the PDF on the Telegram card); fabricated Kubernetes claim caught by the rules and fixed on the second Tailor pass; repeated failure → `needs_human`, no approval; cover letter as its own `letter` document, audited; cached research reused; tier-A auto-enqueue after scoring; idempotent rebuild; rejection → `rejected_by_user` + match verdict; style notes learned from edits and injected into the Tailor. E2E: a pipeline-built package on the job page (PDF served, audit, research, answers) and in the inbox; "Build package" for tier B queues `package.build`. Eval suites ready: `pnpm eval tailor` (5 fabrication traps, target 0 shipped) and `pnpm eval package_fit` (20 real recorded postings, target 100% fit), both on the isolated test DB. **Pending the owner:** an Anthropic API key to run both evals and the acceptance on 10 real tier-A postings (needs onboarding, active tracks and scored matches first), and the "would send" judgment.

## Phase 8: Browser runtime and applying [size: XL]
**Goal**: approved packages get submitted and verified. (SPEC §10, §17; A9)

- [x] `packages/browser`: persistent Chrome context manager, `browser` queue worker, site mutexes, pacing model, element-ref snapshots, detectors (checkpoint, CAPTCHA, login wall, rate limit, validation), evidence capture
- [x] `hh browser:login <site>`; daily session health check
- [x] **Practice range** (`fixtures/ats-forms/`): mock Greenhouse, Lever and Ashby forms, a Workday-like wizard, custom questions, uploads, validation errors, a CAPTCHA placeholder and a confirmation page; Playwright e2e suite
- [x] Deterministic adapters: **Greenhouse, Lever, Ashby** first, with field maps and upload verification; the LLM only for custom questions
- [x] **A9 Applicant** generic agent with the SPEC §10.3 tools, suspend and resume on `ask_user`, the 60-step cap and context editing
- [x] `submit_application` through the gateway; the verification ladder (`application.verify` delayed jobs: page, email, portal, human)
- [x] Then: LinkedIn Easy Apply adapter, Workday adapter (account creation through approval, OTP from Gmail, resume-parse correction), Naukri, Instahyre and Cutshort adapters plus their browser-based discovery connectors
- [x] "Proven ATS" tracking (≥ 10 unassisted successes) feeds autopilot eligibility
- [x] Job detail: evidence gallery (screenshots, final URL, confirmation email)

**Acceptance**
- The practice range passes at ≥ 95% over 3 full runs, with zero submits in dry-run mode.
- **With the user's explicit go-ahead**, dry-run is turned off for `apply` in approve mode, and the first 3 real approved applications (Greenhouse, Lever or Ashby) are submitted with evidence and confirmed by email.

**Verified:** 2026-12-01. `pnpm check` green (201 tests); `pnpm e2e` 21/21. Browser runtime on real Chrome (headless in tests): stable refs, final-submit refusal, uploads verified, detectors (CAPTCHA iframe, validation per field, login wall, confirmation), evidence (`range.int.test.ts`). **Practice range** (`fixtures/ats-forms`, `pnpm range`): Greenhouse/Lever/Ashby-style forms, a Workday-like wizard (account → email OTP → resume parse with planted mistakes), a custom careers form, server-side validation, a CAPTCHA placeholder, a LinkedIn-Easy-Apply-like modal. **3 full dry runs: 24/24 = 100% (≥ 95%), zero submits, zero non-dry actions**, with a filled-form screenshot per run (`phase8.int.test.ts`). Live on the range: all six forms submitted through the gateway with before/after evidence and email/human verify jobs; the A9 agent fixed a server-side validation error and resubmitted; Ashby's custom long-text question drafted from facts and audited; Easy Apply's radio question answered; Workday end to end (account approval → `account.create` through the gateway with the OTP read from Gmail → resume-parse corrections "Senoir Data Enginer"→"Senior Data Engineer", "03/2012"→"03/2021" → the legal question went to the candidate → submitted; sign-in reused from stored credentials); Applicant suspended on `ask_user` with the page kept open and resumed to submit; CAPTCHA → human task that re-runs the apply; confirmation email → triage linked it to the application → `confirmed`; expired session → `login` task; proven-ATS threshold. Two real bugs found and fixed: dry-run status was read from the env instead of the injected gateway policy, and tsx's `__name` helper broke page-side code under the worker (shim installed per context). Browser discovery parsers (JSON-LD + card markup) tested on synthetic pages. **Pending the owner:** (1) the M3 acceptance: explicit go-ahead to lift dry-run for `apply` and the first 3 real approved Greenhouse/Lever/Ashby applications, confirmed by email; (2) `hh browser:login` for LinkedIn/Naukri/Instahyre/Cutshort, after which their markup and Easy Apply get verified on the real sites (Naukri returns "Access Denied" to anonymous headless Chrome, Instahyre needs login, Cutshort's listing API rejects anonymous calls); (3) the generic agent's ≥ 95% on the range with the real model (`ANTHROPIC_API_KEY`).

**→ Milestone M3**

## Phase 9: Outreach [size: L]
**Goal**: the right people get a good message at a human pace. (SPEC §11; A10 and A11)

- [x] Tables `contacts`, `contact_links`, `outreach_threads`, `outreach_messages`
- [x] **A10 Contact Finder** waterfall: posting, LinkedIn hiring team, LinkedIn people search, team pages, email pattern inference, Monid (find and verify) for tier A only
- [x] **Monid client** (`api.monid.ai`: discover, inspect, run, get run), `hh monid:setup` to pin endpoints and set workspace budget controls, `BLOCKED`/402 handling, spend into `action_log`
- [x] **A11 Outreach Writer** (variants per step), audited by A8. Approval cards in the inbox and Telegram
- [x] LinkedIn sends: invite (with or without a note depending on `linkedin.premium` and quota), DM after acceptance (acceptance detected on the next sweep), withdrawing stale invites; the circuit breaker with 72 h pause and acknowledgement
- [x] Email sequences: step 1 after the application is submitted, follow-ups at +4 and +10 days in recipient business hours, cancel on reply or rejection, opt-out handling and `do_not_contact`
- [x] Outreach page (people CRM, threads, sequences, states)

**Acceptance**
- For 5 submitted applications, contacts are found (≥ 1 hiring manager or recruiter each) and drafts are approved. With the user's go-ahead: real invites and emails are sent within caps, replies are detected and follow-ups cancelled automatically.
- A simulated LinkedIn checkpoint (the practice-range page) trips the breaker and pauses the channel.

**Verified:** 2026-12-01. `pnpm check` green (210 tests); `pnpm e2e` 23/23; worker boot registers `contacts.find`, `outreach.send.email`, `outreach.followups`. Migration 0006 (`contacts`, `contact_links`, `outreach_threads`, `outreach_messages`). **Monid client** written against the live API reference at docs.monid.ai (discover, inspect, sync 200 / async 202 + polling, provider misses as `COMPLETED` + non-2xx, free; 402 wallet empty) and tested on those shapes (`monid.test.ts`); `hh monid:setup` pins endpoints (budget controls are app-only, so `caps.monid` is enforced locally; SPEC corrected). `phase9.int.test.ts` with the practice range's LinkedIn mock and fake Gmail: A10 read the hiring team from the job page, guessed `priya.sharma@acme.com` from a known address with an MX check, paid Monid once for the tier-A recruiter (`monid.call` in `action_log` with its cost), kept 2 of 3 contacts; email step 1 drafted by A11, audited, approved with an edit (style sample), sent through the gateway, threaded; the +4-day follow-up threads with In-Reply-To; a reply in the thread is linked by Gmail thread id and cancels the rest; "no thanks" sets do-not-contact and cancels the person's other threads and pending approvals; LinkedIn invite with a ≤ 300-char note (non-Premium quota, top target), acceptance found on the next sweep, DM sent; a 22-day-old pending invite withdrawn; **a simulated checkpoint page tripped the breaker: 72 h pause, every LinkedIn action blocked (`circuit_open`) until acknowledged and expired, high-priority alert**. Two real bugs found and fixed: outreach sends targeted the contact while approvals bind to the message (every approved send would have been rejected), and per-day idempotency keys made repeat LinkedIn status reads return nothing. E2E: Outreach page (threads, step states, variants, do-not-contact) and acknowledging the breaker from Mission Control. **Pending the owner:** the M4 acceptance needs `hh browser:login linkedin`, Gmail, `MONID_API_KEY` + `hh monid:setup`, an Anthropic key, 5 submitted applications, and the explicit go-ahead to send real invites and emails within caps.

**→ Milestone M4**

## Phase 10: Supervisor, learning and analytics [size: M]
**Goal**: the system steers itself within limits and shows what's working. (SPEC §6.7, §7.5; A13)

- [x] **A13 Supervisor**: daily `DailyPlan`, self-tuning actions within the SPEC §6.7 limits, proposals as approvals, and the brief written into the digest
- [x] Autopilot graduation proposals (≥ 20 approvals, ≤ 10% edits, zero quality rejections), and automatic demotion on incidents
- [x] Analytics page: funnels by track, source, channel and template, message variant reply rates, time to response, cost per application, scorer agreement trend
- [x] Measure the real cost per application against the SPEC §16.5 estimate and report it to the user (feeds open question O5)

**Acceptance**
- Over a week of real running, the Supervisor's plans are sensible (user review). Analytics numbers reconcile with the raw tables.

**Verified:** 2026-12-01. `pnpm check` green (213 tests); `pnpm e2e` 24/24; worker registers `supervisor.daily` (07:30 IST). Analytics are SQL over the raw tables (`packages/db/src/analytics.ts`) and reconcile with hand-counted seeded data and raw counts (`phase10.int.test.ts`): funnels by track and source, apply method and template, outreach per channel and per first-message variant, hiring-manager email reply rate, median time to response, cost per application (Claude runs tied to the application, its match and threads, plus Monid), weekly scorer agreement, applying quality and the safety counters; the page shows each SPEC §2 metric against its target (e2e). A13 Supervisor: a plan with five actions was applied strictly within §6.7 (4 keyword additions capped at 3; thresholds asked 95/40 clamped to 80/55; the 10-hour-stuck package requeued; the failing source paused) and the track retirement became an approval applied only when approved; the brief reached the digest. Autopilot: proposed after 20 clean approvals (once), not with >10% edits or a quality rejection; approved → mode on; a breaker trip and an uncertain submit demote immediately (the Phase 9 breaker test was updated for this). `hh costs` reports real cost per application vs the $1–3 estimate and the bulk agents' share (O5). **Pending the owner:** a week of real running to review the Supervisor's plans and the real cost per application (needs the earlier go-aheads and an API key).

## Phase 11: Run it for real [size: M]
**Goal**: unattended and recoverable on this Mac.

- [x] LaunchAgents for web and worker (`~/Library/LaunchAgents/local.headhunter.{web,worker}.plist`), `hh service install|uninstall|status|logs`
- [x] Production build (`pnpm build`) and start scripts; log rotation
- [x] Nightly `pg_dump` to `~/.headhunter/backups` (keep 14) plus `hh db:restore`
- [x] Optional `caffeinate` during working hours (setting)
- [x] Final hardening pass: budget caps, kill switch drill, secret scan, `hh doctor` covers everything
- [x] User-facing README: setup checklist and daily operation

**Acceptance**
- After a reboot and login, the services come up. The digest arrives the next morning, and a kill-switch drill stops all activity within a minute.

**Verified:** 2026-12-01. `pnpm check` green (218 tests); `pnpm e2e` green. LaunchAgent plists (`local.headhunter.{web,worker}`, user agents, RunAtLoad, KeepAlive on crash, 30 s throttle, logs to `~/.headhunter/logs`) pass `plutil -lint` (`ops.test.ts` and on the generated output); `hh service install|uninstall|status|logs` (with `--print`). The exact launchd commands were run with launchd's minimal PATH: `start-worker.sh` (wait for Docker/Postgres, migrate, worker ready) and `start-web.sh` (production build on 127.0.0.1:3737 answering `/api/health`) both came up and stopped cleanly. `pnpm build` produces the dashboard build. Nightly `backup.nightly` (03:15 IST): `pg_dump -Fc` via the Postgres container + artifact manifest, keep 14, log rotation (copy-and-truncate); `hh db:backup` ran on the real setup, and a dump was restored into a scratch database with identical rows (`phase11.int.test.ts`); `hh db:restore` refuses without `--yes`. Optional `caffeinate` (`settings.power`) only inside the window (unit-tested). Hardening: `hh drill` paused, blocked all 11 action types without running them in 17 ms, and restored the state (also an integration test); `pnpm secrets:scan` (repo, logs, database) is clean; `hh doctor` covers Docker, Postgres + migrations, Typst, poppler, Chrome, Keychain, data dir, dry-run lock, Anthropic, Gmail, Telegram, sessions, Monid, breakers, LaunchAgents, heartbeat, backups and disk. The backup module is kept out of the web bundle. README.md: setup checklist and daily operation. **Pending the owner (M5):** installing the LaunchAgents (`pnpm hh service install` changes what starts at login, so it is yours to run), then a reboot + login check, and the next-morning digest (needs Gmail/Telegram).

**→ Milestone M5**

---

## First-run setup checklist (user)

These are needed before the phases that use them:

| Needed by | Item |
|---|---|
| P0 | Docker Desktop running; `brew install typst poppler`; Google Chrome installed |
| P1 | Claude Code signed in to the claude.ai plan (`claude`, then /login); an Anthropic API key only for the `api` provider (ADR 005) |
| P6 | Sign in to Gmail once in the Headhunter Chrome (`hh browser:login gmail`, ADR 006; no Google Cloud project needed); a Telegram bot token from @BotFather |
| P8 | Log in to LinkedIn, Naukri and the others once in the Headhunter Chrome profile (`hh browser:login`) |
| P9 | Monid API key (`monid_live_…`) and a funded wallet |

## Top risks to the plan

| Risk | Where | Plan |
|---|---|---|
| Typst live preview and fit markers are harder than expected | P3 | Start with server-side SVG preview. typst.ts is an enhancement. Prove the marker query on a minimal template before building the gallery. |
| ATS form variety | P8 | Adapters for the top 3 first, measure on the practice range, and let the generic agent plus human handoff cover the long tail |
| LinkedIn DOM changes or restrictions | P5, P8, P9 | Isolated selectors module with snapshot tests, the circuit breaker, and guest endpoints for discovery |
| Claude cost above estimate | P5, P7, P8 | Batches for scoring, caching discipline, deterministic adapters, per-agent effort tuning; give the user real numbers in P10. Since ADR 005 the default provider is the claude.ai plan: the risk becomes usage limits, handled by pausing until the reset, cheaper bulk models and grouped scoring |

## Post-plan changes

- **2026-12-01, ADR 005: Claude Code is the default LLM provider.** Agents run through the Claude Agent SDK on the owner's claude.ai login (no API key); the API path remains as `hh llm:provider api`. Usage limits pause model work until the reset (jobs re-scheduled, nothing dropped); Scorer on Sonnet and Inbox Triage on Haiku; nightly scoring in groups of ≤ 10 postings per call. Verified: `pnpm check` (229 tests, incl. `FakeClaudeCode` provider tests, grouped scoring, job deferral and the test-database guard), `pnpm e2e` 24/24 with no real model calls, `pnpm build`, `pnpm secrets:scan`, worker boot; live on the owner's Pro login: `hh doctor` (login and plan), `hh llm:status --live` (Haiku), the toy agent on Opus 5.5 with MCP tools, and an ask_user suspend → resume on Haiku against the test database.
- **2026-12-01, ADR 006: Gmail through its own screen.** The owner can't create Google Cloud credentials, so Gmail runs in the Headhunter Chrome: `hh browser:login gmail` signs in through a plain Chrome window on the profile; `browserGmail` reads through Gmail search plus each message's original, and sends through compose (new mail) and Reply (follow-ups), with a recipient check before Send and confirmation in Sent after it (doubt = uncertain outcome, never a second send). `gmailClient()` picks the API when its OAuth client is in Keychain, else the screen. Verified: `pnpm check` (243 tests: 6 helper unit tests and 8 practice-range tests covering incremental sync, one-time codes, compose above the signature, Reply threading, a names-only reply box, a wrong-recipient refusal, Gmail's error dialog, a silent failure becoming uncertain and blocking the gateway retry, the read-only diagnosis and sign-out), `pnpm e2e` 24/24. **Pending the owner:** `pnpm hh browser:login gmail` (worker stopped), whose read-only check confirms the real Gmail screen, then `HH_DRY_RUN=false pnpm hh gmail:check --send-test` (self_email dry-run off) to prove sending.
- **2026-12-01, Monid API shapes.** `hh monid:setup` failed because the live API (ahead of docs.monid.ai) now sends prices as `amount: { value, currency }` and describes inputs per request part (`input.queryParams` / `input.body`), with runs taking `input: { queryParams, body, pathParams }`. The client reads both shapes (`priceUsd`, `monidParamParts`), pins where each parameter goes (`settings.monid.endpoints.*.params`) and builds run inputs to match (`monidInput`); flat inputs remain for endpoints pinned without parts. Verified: `pnpm check` (244 tests, incl. recorded live shapes) and a live `hh monid:setup` (free discover and inspect only) pinning Hunter's email finder ($0.0245 per found address) and verifier ($0.01225 per definitive verdict). No paid run was made.
- **2026-12-02, ADR 007: the profile questionnaire.** Profile and Interview became a Typeform-like questionnaire: the resume first, the owner's own LinkedIn profile read in the background (each page a gateway `linkedin.profile_view` flagged `ownProfile`: not held to the read window; a sign-out doesn't trip the breaker), both extracted without writing facts, one reconciliation that prepares every question (conflicts, gaps, logistics, then ~5 preferences), instant answers with optional follow-ups for free text, a review and a final write. The chat interview page is removed. Verified: `pnpm check` (247 tests, incl. `questionnaire.int.test.ts`: LinkedIn read on the practice range with "…see more" expanded, empty pages skipped and one profile view per page, both extractions, reconcile with sanitizing, held vs immediate facts, follow-up insertion, keep/drop, skip, finish; signed-out without a breaker trip; resume-only), `pnpm e2e` 26/26 (the resume step and wait screen, keyboard flow with Back into the review and save, the thinking screen). **Pending the owner:** the first real run (`pnpm hh browser:login linkedin` first for the LinkedIn part).
- **2026-12-02, ADR 008 and ADR 007 amendment: fixes from the first real day's logs.** Four "Propose tracks" presses ran four Strategist runs and turned 6 roles into 14 active tracks, which doubled the LinkedIn searches (5 got HTTP 429) and would have doubled scoring. Now one Strategist run at a time (409 and a "working" banner), a review instead of a fresh set once tracks exist, duplicate roles dropped in code (`sameRole`), no place words in exclusions, binding `target_roles` / `deal_breakers`, retired tracks' searches off and their matches unscored, and LinkedIn searches 2 minutes apart. Questionnaire: select answers stored as labels, pay as `{amount, currency}`, free-text logistics answers interpreted into a value plus a note, the required logistics always asked (`withRequiredLogistics`), `reopenWithQuestions` for a missed one, and a successful own-profile read marks LinkedIn signed in. Also: the status bar's hydration warning, pay and start date on forms (`logisticsValue`), and the logistics tab shows notes. Verified: `pnpm check` (unit and integration tests incl. the real duplicate titles, the busy guard, retired-track sources and scoring, interpreted pay and labels, reopening), `pnpm e2e` (incl. the Tracks review button and 409). Owner data, after a backup: 8 duplicate tracks retired (6 kept, one per role), place words removed from 2 kept tracks, preference codes relabelled, the CTC and relocation answers re-interpreted (2 small Claude calls), the questionnaire reopened for work authorization, LinkedIn marked signed in, the 8 sample company boards turned off, and the hard filters re-run.
- **2026-12-02, ADR 009: hourly scoring, and the service installed.** Nothing had been scored by the end of the first day because scoring ran only at 01:30 IST, which buys nothing on Claude Code. `scoring.batch.submit` now runs hourly; runs skip queued matches and release ones stuck queued for 2 hours while nothing is scoring. The owner asked for unattended running, so web and worker now run as LaunchAgents (`hh service install`) and `power.caffeinate` keeps the Mac awake 09:00 to 21:00 IST. Two install bugs surfaced and were fixed. First, the LaunchAgent PATH missed `~/.local/bin`, where typst lives, so packages would have failed at compile; `servicePath` now adds the directory of each tool the services run. Second, reinstalling while running failed with "Bootstrap failed: 5" because `bootout` returns before the worker has drained; `service install` now waits for the label to go. Verified: `pnpm check` (279 tests), `pnpm build`, a reinstall while running (6 s), and the service status and heartbeat. Under launchd, 139 matches were queued in 17 groups and the first scored in 20 s. The first tier-A match (a senior product role, score 75) built automatically: research, Tailor, Truth Auditor and PDF, then an approval with a Telegram card. A worker stopped mid-job retried its package and returned its scoring group to pending, as designed.
- **2026-12-02, ADR 010: a new vertical on request.** Tracks → New vertical opens a full-screen flow.
  - The flow: the owner describes a role; A15 (Vertical Planner) checks the facts, the tracks and the market (the wait screen shows its real searches and job counts); one question per screen; one round of follow-ups at most; a review of the drafted track.
  - The owner's choices: active at once on confirm; think, flow, then follow-ups; overlaps and weak fits are told, and the owner chooses. Code asks the overlap and weak-fit questions, and a draft that duplicates a track brings the overlap question in.
  - Confirming creates an active track with its own master resume (`activateTrack`, moved out of the approval handler) or widens the existing one. `matchKnownPostings` matches open postings already found, then a sweep and scoring are queued.
  - Client components now import pure schemas from `@hh/core/schemas/index`: the index pulls in `node:fs`, and the production build failed.
  - Verified: `pnpm check` (295 tests: 11 new unit, 5 new integration covering create with a follow-up, widen, stop, the late overlap and no questions); `e2e/vertical.spec.ts`, `tracks.spec.ts` and `profile.spec.ts` (10 passed).
- **2026-12-02, ADR 011: readable resumes.** The owner found compiled resumes cramped. The master was set to 1 page, so the fit ladder took it to 0.5 in margins, 10 pt type and 85% spacing, and it still failed. The first tier-A package was approved at those minimums too. Fixes:
  - **Readability floors.** The ladder stops at 10.5 pt, 0.7 in margins and 92% spacing. Past that, the Tailor cuts bullets.
  - **Page budgets.** Master and track masters have no page limit; they are never sent. Job forks are always 1 page.
  - **`ats-plain`.** Real white space, title and dates on one line with company and place beneath, item gaps larger than line spacing, and a contact line that never leaves a dangling separator (`contact-line`).
  - **New `clean` template,** modelled on the owner's own resume. The ATS lint now accepts an entry's title and company in either order.
  - **No stale layouts.** Template hashes go into the compile cache key, and stale gallery previews are cleared.
  - **Rebuilding before applying.** A new `approved → packaging` transition, reached with `hh repackage <id>`.
  - **Entry and section cuts.** The first rebuild ended `fit_failed`: even with no bullets, a long history of roles, education rows and projects ran past one page at the readable size. The Tailor gained `drop_entry` and `drop_section` (never experience, education, the summary or anything locked), with a cut order in its prompt.
  - **Verified:**
    - `pnpm check`: 301 tests, incl. the floors, no-limit masters, 1-page job forks, the date split, the contact line wrapping, rebuilding an approved package, and entry and section cuts;
    - `e2e/studio.spec.ts`, `practice-range.spec.ts`, `tracks.spec.ts` and `vertical.spec.ts`: 9 passed;
    - `pnpm build` and a service restart.
  - **Owner data:** the master and track masters recompiled at full size, with no page limit and no longer `fit_failed`. The approved package was rebuilt and is waiting for a fresh approval:
    - 1 page, 10.5 pt, 0.75 in margins;
    - projects, school-level education and an older role dropped;
    - the audit passed on its second attempt.
