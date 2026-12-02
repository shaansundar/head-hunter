# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

**Headhunter** is a local-first, single-user agent system that acts as the owner's personal headhunter. It learns their career, proposes pivot roles, hunts jobs, tailors resumes, applies, reaches out to hiring managers, and tracks everything in a dashboard.

All phases (0–11) are implemented; `docs/PLAN.md` shows how each was verified and what still needs the owner (keys, logins, go-aheads). `README.md` is the user guide. The source of truth is:

- `docs/SPEC.md`: what to build. Section references like "SPEC §9.5" point here.
- `docs/PLAN.md`: build order (Phases 0–11) with checkboxes and acceptance criteria. Read the "How to execute this plan" section before starting work. Tick the checkboxes as tasks land.

If you change the design, update SPEC.md in the same change and add `docs/adr/NNN-title.md`.

## Commands

Keep this list accurate as commands are added.

```bash
pnpm i
pnpm db:up / db:down                 # Postgres 17 in Docker on 127.0.0.1:5442
pnpm db:generate / db:migrate / db:studio   # Drizzle (packages/db)
pnpm dev                             # web (127.0.0.1:3737) + worker via turbo
pnpm dev:web | pnpm dev:worker
pnpm check                           # typecheck + biome lint + vitest; must pass before a task is done
pnpm exec vitest run <path-or-pattern>               # run a single test file (unit + integration projects)
pnpm exec vitest run --project integration <path>   # only Postgres-backed *.int.test.ts (needs db:up)
pnpm e2e                             # Playwright (real Chrome): dashboard on a production build at 127.0.0.1:3738
                                     #   against the headhunter_test DB, plus the practice range (fixtures/ats-forms)
pnpm exec playwright test e2e/<spec>.ts   # one e2e spec
pnpm eval <agent>                    # agent golden sets in fixtures/evals/<agent> (tailor, package_fit run on headhunter_test); real model calls
pnpm range                           # practice range (mock ATS forms) on 127.0.0.1:3739
pnpm build                           # production build of the dashboard (apps/web/.next), used by the LaunchAgents
pnpm secrets:scan                    # secrets in repo files, ~/.headhunter/logs and the database (exit 1 on a hit)
pnpm hh <cmd>                        # operator CLI: doctor, pause|resume, run <agent> [--dry-run], repackage <applicationId>, secret:set <name>,
                                     #   sources:*, gmail:check [--send-test], gmail:auth [--client file] (optional API),
                                     #   telegram:link [--token t], digest [--send],
                                     #   browser:login <gmail|linkedin|naukri|instahyre|cutshort|url>, monid:setup, breaker:ack <site>, costs,
                                     #   service install|uninstall|status|logs, db:migrate, db:backup, db:restore [file] --yes, drill,
                                     #   llm:status [--live], llm:provider <claude_code|api>, llm:resume
```

Docker runs through Colima on this Mac (no `docker compose` plugin); `scripts/compose.sh` falls back to `docker-compose`. Tests are isolated from the owner's data: unit and integration tests use `headhunter_test` and `HH_DATA_DIR=$TMPDIR/hh-test-data` (set in `vitest.config.ts`); `resetTestDb()` refuses any database whose name doesn't end in `_test`. Agent tests run the real Anthropic SDK against a scripted `fetch` (`@hh/llm/testing/mock-anthropic`, provider pinned to `api`), or the Claude Code provider against `FakeClaudeCode`, so they need no key, login or quota.

External tools the code shells out to: `typst` (resume compile and query) and `poppler` (`pdftotext`, `pdftoppm`). `pnpm hh doctor` checks for them.

## Architecture (big picture)

- **Three processes on this Mac**: Postgres (Docker), `apps/web` (Next.js dashboard plus a thin API), and `apps/worker` (one long-running Node process: pg-boss queues and cron, agents, the Playwright browser, the Telegram bot, the Typst compiler). `apps/cli` is the `hh` operator CLI. In production, web and worker run as **user LaunchAgents** (a headed Chrome and Keychain access both need the GUI session).
- **Postgres is the only source of truth**: domain tables, the pg-boss job queue, and LISTEN/NOTIFY feeding the dashboard's SSE stream. The web app never drives the browser or performs external side effects. It writes intents and enqueues jobs, and the worker does the work.
- **Process-wide singletons**: the pg pool, the drizzle instance, pg-boss and the single LISTEN connection live on `globalThis` (`packages/db/src/client.ts`, `queue.ts`, `events.ts`). Next.js bundles each route separately, so module-level singletons would open one pool per route and exhaust Postgres connections. Keep new shared clients on `globalThis` too. Only the worker calls `setQueueRole("worker")` (cron and maintenance); web and CLI only send jobs.
- **The pipeline** (SPEC §6.1) is deterministic code: explicit state machines in `packages/core` for postings, applications, outreach and human tasks, with LLM agents (SPEC §5, A1–A15) as steps. Every transition writes a timeline event.
- **Packages**:
  - `core`: zod domain schemas, state machines, policy, ActionGateway, config
  - `db`: Drizzle schema and migrations
  - `llm`: providers (Claude Code via the Agent SDK, the Anthropic API), runtime, tracing, cost, usage-limit pauses, batches
  - `agents`: agent definitions, plus prompts in `packages/agents/prompts/*.md`
  - `browser`: Playwright persistent profile, pacing, site adapters, detectors
  - `sources`: job source connectors and ATS resolver
  - `resume`: RMD parser, Typst templates, compiler, fit engine, ATS lint, diff and merge
  - `integrations`: Gmail, Telegram, Monid, Keychain
- **The resume pipeline** (SPEC §9): Resume Markdown (RMD, with `{#id fact= prio=}` attributes) goes to a `ResumeAST` (zod), then `data.json`, then a Typst template, then a PDF. Templates must emit `<hh-pos>` position markers, which the fit engine reads through `typst query`. Documents form a tree (master, then track masters, then job forks). Revisions are append-only. Submitted PDFs are frozen, content-addressed artifacts. Entries reach templates with `where`/`when` (the `::` line split) and `section`; `hh.typ` has `contact-line`. A template change invalidates cached compilations and gallery previews through `templateHash`.
- **Resume preview** is server-rendered SVG from the same Typst CLI and fonts as the final PDF (ADR 001); client components may import only the pure RMD modules (`@hh/resume/rmd/parse`), the pure schemas (`@hh/core/schemas/index`) and types, never the `@hh/resume` or `@hh/core` index (they pull in the DB, `node:fs` and child processes; the production build fails).
- **Profile questionnaire** (SPEC §7.2, ADR 007): `/profile` opens it until one is done. The state lives in a `conversations` row of kind `questionnaire` (`QuestionnaireState` in `@hh/core`); the dashboard applies answers that need no model (`@hh/db` repos/questionnaire, row-locked); the worker reads the owner's LinkedIn (`readOwnProfile`, `ownProfile` gateway flag, no breaker trip on sign-out), extracts both sources without writing facts, reconciles them in one call (`prepareQuestionnaire`) and writes held items at the end. Select answers are stored as labels and pay as `{amount, currency}`; free-text logistics answers are interpreted into a value plus a note; `withRequiredLogistics` always asks the form-critical keys. Tests: `questionnaire.int.test.ts` (range `/linkedin/in/me/` mock, MockAnthropic routes `# A1 Profile Builder` and `# A2 Profile questionnaire`) and `e2e/profile.spec.ts` (`seed("questionnaire")`).
- **Tracks** (SPEC §7.3, ADR 008): ask the Strategist only through `requestTrackProposals` (one run at a time; initial when there are no tracks, a review after). `proposeTracks` drops roles an existing track covers (`sameRole` in `@hh/core`) and place words from exclusions (`cleanExclusions`). A track's own sources and pending matches follow its status (`syncSources`, scoring takes active tracks only). The owner can add a vertical in their own words (ADR 010, `/tracks/new`). It is a `conversations` row of kind `vertical`. A15 (`vertical.ts`, agent `vertical_planner`) plans, then drafts. The overlap and weak-fit questions are built in code. Confirming runs `activateTrack`, then `matchKnownPostings`. Tests: `vertical.int.test.ts` (MockAnthropic route `# A15 Vertical Planner`) and `e2e/vertical.spec.ts` (seeds `vertical`, `vertical-draft`, `vertical-finish`).
- **Human-in-the-loop** (SPEC §6.4, §6.6, §14): `createApproval` and `openHumanTask` (packages/db repos) notify the dashboard and, when enabled, queue a Telegram card (`notify` queue). Decisions go through `decideAndApply` / `resolveAndResume`, which hand the effect to the worker (`approval.apply`, `agent.resume`, or the blocked job). The worker's Telegram bot (`apps/worker/src/telegram.ts`) answers only the linked chat id and strips card buttons when a decision is made anywhere.
- **Gmail** goes through the `GmailApi` interface (`packages/integrations/src/gmail`). Get it with `gmailClient()` (`@hh/browser`): the Gmail screen in the Headhunter Chrome (`browserGmail`, ADR 006; signed in by `hh browser:login gmail` in a plain Chrome window), or `realGmail()` when an API OAuth client is in Keychain. Tests use `FakeGmail`, or `browserGmail({ base: range.url + "/gmail" })` against the practice range's Gmail-like page (`testing/gmail-mock.ts`). Sends go through the gateway; never call `sendGmail` outside a `perform`. On the screen backend, anything after Send is pressed that can't be confirmed in Sent is an `UncertainOutcomeError` (never retried); errors before it are `GmailScreenError`. Labels aren't applied there. A12 triage effects attach with `onTriaged(category, fx)` and entity linkers with `addEntityLinker`.
- **Packages** (SPEC §9.8, ADR 003): the Tailor changes resumes only through patch ops (`@hh/resume` `applyPatch`): fact-cited text, skills never added, locks respected. `ruleAudit` then the LLM Truth Auditor gate every package; any `high` issue loops back (≤ 2), then `needs_human`. Test helpers: `MockAnthropic.route(promptHeading, ...replies)` scripts interleaved agents; `packages/agents/src/testing/candidate.ts` seeds the sample candidate (facts matching `sample.rmd`).
- **Applying** (SPEC §10, ADR 004): the `browser` queue (concurrency 1) runs `applyNow`. Greenhouse, Lever and Ashby use deterministic adapters; Workday and Easy Apply use `driveWizard`; anything else uses the A9 agent. Only `submitViaGateway` clicks a final submit (`PageActions.click` refuses it). Tests use `new BrowserManager({ headless: true, lock: false, profileDir: tmp })`, `startPracticeRange(port)` and `setApplyDeps(...)` (gateway policy, Gmail fake, in-memory secrets); vitest sets `HH_BROWSER_HEADLESS=true` and `HH_BROWSER_PACE=none`. Packages importing `@hh/browser` need the DOM libs in their tsconfig. Page-side code relies on the `__name` shim that `BrowserManager` installs (tsx keepNames).
- **Outreach** (SPEC §11): after a submit, `contacts.find` runs A10 (free routes first, Monid for tier A only, ≤ 2 contacts). Then `startOutreach` → A11 draft → audit → `approval(kind=outreach)` bound to the `outreach_message`. Approval schedules emails in recipient business hours (`outreach.send.email`) or LinkedIn sends on the browser queue (`li.send`). `outreach.followups` drafts +4/+10-day follow-ups; the browser `li.sweep` handles acceptances and withdrawals. LinkedIn tests use the range's `/linkedin` mock (`LinkedInDeps.base`).
- **Analytics** are plain SQL in `packages/db/src/analytics.ts` (the page, `hh costs` and the Supervisor share them); a new metric goes there with a reconcile test. Supervisor self-tuning is an allowlist in `applySupervisorAction`; widen it only with a SPEC §6.7 change.
- **Running for real**: `hh service install` writes user LaunchAgents (`local.headhunter.{web,worker}`) that run `scripts/start-{web,worker}.sh` (wait for Docker/Postgres, migrate, start). The worker's `backup.nightly` does `pg_dump` via `docker exec headhunter-postgres-1` (import from `@hh/db/backup`, kept out of the web bundle) and rotates logs; `settings.power` drives optional `caffeinate`.
- **User data lives outside the repo** in `~/.headhunter/` (`HH_DATA_DIR`): artifacts, logs, backups and `chrome-profile`. Secrets live in macOS Keychain (service `headhunter`, read through `@napi-rs/keyring`), and an env var of the same name overrides Keychain.

## Invariants (do not break)

1. **All outward side effects go through `ActionGateway.execute()`** (`packages/core/src/gateway/`). That covers applying, LinkedIn invites and DMs, emails, Monid calls and account creation. The gateway checks kill switch, channel mode, approval, caps, quiet hours, idempotency key and dry-run, then writes `action_log`. Never call Gmail send, a browser submit or Monid run from anywhere else.
2. **Truthfulness**: resume, letter, answer and message content must trace to `facts`. The Tailor edits through AST patch ops, and the Truth Auditor (A8) must pass before anything is published. Never add a skill, metric, title or date that has no fact behind it.
3. **Idempotency keys** on every side effect (`apply:{postingId}`, `li-invite:{contactId}`, `email:{threadId}:{step}`). A retry must never double-apply or double-send.
4. **Browser**: one browser task at a time (the `browser` queue has concurrency 1), site mutexes, and human pacing for logged-in sites. Gmail is the one exception: it runs in its own tab under the `gmail` mutex beside the queue, so an application can read its one-time code (ADR 006). LinkedIn caps and the circuit breaker are in SPEC §6.5 and §11.4. Never bypass them, not even in a script.
5. **No real side effects in development or tests**: `HH_DRY_RUN=true` by default. Email tests go only to the owner's own address. LinkedIn tests are read-only. The first real application or outreach needs the owner's explicit go-ahead.
6. **The resume fit engine never publishes a PDF** that is over its page budget, has an orphaned heading or splits an entry. It produces `fit_failed` instead. It never shrinks below 10.5 pt, 0.7 in margins or 92% spacing (`READABLE`, ADR 011): content is cut instead (the Tailor). Master and track masters have no page limit; job forks are 1 page.
7. **Schedules and dates** use the `Asia/Kolkata` timezone. Onsite or hybrid roles are valid only in Bengaluru. Every other role must be remote _and open to India-based candidates_ (SPEC §7.4).

## Claude usage (packages/llm, packages/agents)

- **Two providers** (ADR 005): `claude_code` (default) runs agents through the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) on the owner's claude.ai login, with no API key; `api` uses `@anthropic-ai/sdk`. `settings.llm.provider` chooses, `HH_LLM_PROVIDER` overrides it, and `setLlmProviderOverride` switches in tests. `runAgent`, `extract`, `startSuspendable` and `resumeSuspendable` dispatch; new LLM code must work on both providers.
- **Claude Code sessions are isolated** (`packages/llm/src/claude-code.ts`): `settingSources: []`, `strictMcpConfig`, built-in tools off except WebSearch/WebFetch, `dontAsk`, cwd `~/.headhunter/claude-code`, API-key env vars stripped. Agent tools are an in-process SDK MCP server (`mcp__hh__*`); results come through `submit_result` (agents) or `outputFormat` (extract). `ask_user` suspends with the PreToolUse `defer` decision and resumes the session with the answer as the next message. Never load the owner's settings, plugins or hooks into these sessions.
- **Usage limits**: a rejection throws `UsageLimitError` (run `rate_limited`, `settings.llm_pause` set). The worker's `runJob` re-sends the job with `startAfter` the reset, so never catch and swallow `UsageLimitError` in agent code (`isUsageLimitError`). New runs check the pause before starting a process.
- **Bulk models**: Scorer on `claude-sonnet-5-5`, Inbox Triage on `claude-haiku-5-5`, everything else `claude-opus-5-5` (`BULK_MODELS` in core settings). Scoring on Claude Code is grouped (≤ 10 postings per call, `scoring.group`); Message Batches exist only on the API provider.
- Tests: `FakeClaudeCode` (`@hh/llm/testing/fake-claude-code`, `route(promptHeading, ...replies)`) drives the real MCP server and hooks; existing tests pin `HH_LLM_PROVIDER=api` and use MockAnthropic. Live checks (`hh llm:status --live`) spend the owner's quota: run them only when needed.
- API provider rules: **always set `output_config.effort` explicitly** (Opus 5.5 defaults to `medium` and can't disable thinking, so no `budget_tokens` or `thinking: disabled`). Opus 5.5 rejects forced `tool_choice`; agents finish with a `strict: true` `submit_result` tool; tool-less extraction uses `client.messages.parse` with `zodOutputFormat`. Tool loops use `client.beta.messages.toolRunner` with `betaZodTool`; suspending agents use a manual loop with **append-only** history. Check `stop_reason === "refusal"`; interactive calls send `betas: ["server-side-fallback-2026-07-01"]` and `fallbacks: "default"` (not on Batches). Caching layout: stable tools, frozen system prompt, candidate context, then task.
- Load the `claude-api` skill before writing or changing Anthropic SDK calls, and read the Agent SDK's `sdk.d.ts` (or code.claude.com/docs/en/agent-sdk) before changing Claude Code calls. Don't write either from memory.
