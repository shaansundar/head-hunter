# Headhunter

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24](https://img.shields.io/badge/node-%3E%3D24-339933)
![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey)

**A personal headhunter that runs on your own Mac.** Headhunter learns your career. It proposes roles you could move into and finds jobs that fit. For each one it tailors a resume that stays truthful, then applies and reaches out to the hiring manager. Everything is tracked in one dashboard, and you approve every outward step until you choose otherwise.

It is a single-user, local-first system: a Next.js dashboard, a Node worker running Claude agents, and Postgres in Docker. Your data stays on your machine. Secrets go in the macOS Keychain. Nothing is applied for or sent until you lift dry run and approve it.

> **Status.** This is a working personal project, built for one India-based job seeker and used for real. It is macOS-only and opinionated, and its defaults reflect that user (see [Configuration](#configuration)). Expect rough edges, and read [Responsible use](#responsible-use) before pointing it at real accounts.

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Safety model](#safety-model)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Using it](#using-it)
- [Configuration](#configuration)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Responsible use](#responsible-use)
- [License](#license)

## What it does

- **Builds your profile from your resume and LinkedIn.** A Typeform-style questionnaire reads your resume and your own LinkedIn profile. It asks only what the two leave unclear: conflicts, gaps, notice period and pay. Every claim Headhunter later writes must trace back to a fact from this profile.
- **Proposes target roles ("tracks").** A Career Strategist agent proposes roles with evidence and gaps, and you approve the ones you want. You can also describe a role in your own words (**New vertical**). The agent checks the market and your fit, asks a few questions, then starts hunting.
- **Finds jobs.** It searches public job boards (RemoteOK, Remotive, Himalayas, Jobicy, We Work Remotely, Arbeitnow, Hacker News "Who is hiring") and company career pages (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee, Personio, Workday). It also runs LinkedIn guest search and, when you're logged in, Naukri, Instahyre and Cutshort. Postings are normalized, de-duplicated and filtered against your location and deal-breakers.
- **Scores matches.** Each posting gets a 0–100 score with a rationale: must-have gaps, strengths and a pivot angle. You can mark agree or disagree, and that feedback teaches the scorer.
- **Tailors truthful resumes.** Resumes are written in Resume Markdown (RMD) and typeset with [Typst](https://typst.app).
  - A master resume, plus one fork per track and one per job, with diffs, merges and locks.
  - The Tailor edits only through patch operations that cite facts.
  - A deterministic rule audit and an LLM Truth Auditor gate every package.
  - A fit engine keeps job resumes to one readable page, and an ATS lint checks text extraction and reading order.
- **Applies.** Deterministic adapters handle Greenhouse, Lever and Ashby. A wizard driver handles Workday and LinkedIn Easy Apply, and an agent handles everything else. Each submission keeps screenshots and the filled values as evidence. CAPTCHAs, legal questions and anything uncertain come back to you as tasks.
- **Reaches out.** After you apply, it finds up to two relevant people, using free sources first and a paid email finder only for top matches. It drafts a short, specific note for you to approve, then follows up at +4 and +10 days.
- **Reads your inbox.** Gmail is triaged for confirmations, rejections, interview invites, assessments and one-time codes, and each email is linked to its application.
- **Keeps you in the loop.** There's a morning digest, Telegram cards for one-tap approvals, an inbox with keyboard shortcuts, Mission Control (caps, spend, queues, alerts) and analytics. A Supervisor agent proposes small, bounded tuning changes.

## How it works

```mermaid
flowchart LR
  subgraph Sources
    B[Job boards & ATS APIs]
    L[LinkedIn / Indian job sites]
  end
  B & L --> N[Normalize · de-dup · filter]
  N --> S[Scorer]
  S -->|tier A| P[Packager<br/>research → Tailor ⇄ Truth Auditor → PDF]
  P --> A{Your approval}
  A -->|approved| AP[Applicant<br/>adapters · wizard · agent]
  AP --> G[(ActionGateway<br/>caps · dry run · audit log)]
  AP --> O[Outreach<br/>find contacts → draft → approve → send]
  O --> G
  I[Gmail triage] --> T[Timeline & tasks]
  G --> T
```

There are three processes on your Mac:

| Process                  | What it does                                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Postgres** (Docker)    | The only source of truth: domain tables, the [pg-boss](https://github.com/timgit/pg-boss) job queue, and LISTEN/NOTIFY for live dashboard updates. |
| **`apps/web`** (Next.js) | The dashboard and a thin API. It never drives the browser or performs side effects; it writes intents and enqueues jobs.                           |
| **`apps/worker`** (Node) | Queues and cron, the agents, one headed Chrome profile (Playwright), the Telegram bot and the Typst compiler.                                      |

The pipeline is deterministic code: explicit state machines for postings, applications, outreach and tasks. LLM agents are steps inside it:

|     | Agent                    |     | Agent                                            |
| --- | ------------------------ | --- | ------------------------------------------------ |
| A1  | Profile Builder          | A9  | Applicant                                        |
| A2  | Profile questionnaire    | A10 | Contact Finder                                   |
| A3  | Career Strategist        | A11 | Outreach Writer                                  |
| A4  | Company Scout            | A12 | Inbox Triage                                     |
| A5  | Eligibility & Fit Scorer | A13 | Supervisor                                       |
| A6  | Researcher               | A14 | Template Designer (recreates your resume's look) |
| A7  | Tailor                   | A15 | Vertical Planner                                 |
| A8  | Truth Auditor            |     |                                                  |

Agents run on Claude through the [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview), using your claude.ai plan by default. An Anthropic API key works as an alternative.

## Safety model

These are invariants in code, not conventions:

- **One gateway for every outward action.** Applying, LinkedIn invites and messages, emails and paid lookups all go through `ActionGateway.execute()`. It checks the kill switch, channel mode, approval, caps, quiet hours and idempotency key, writes an audit log, and honours dry run.
- **Dry run is the default.** With `HH_DRY_RUN=true`, nothing irreversible happens: forms are filled and photographed but not submitted. You lift it per channel, and approvals stay on.
- **Truthfulness.** Resume, letter, answer and message text must cite stored facts. Skills, metrics, titles and dates can't be invented. The Truth Auditor must pass before anything is published.
- **No double sends.** Every side effect carries an idempotency key, and an uncertain outcome is never retried automatically.
- **Careful with LinkedIn.** Conservative daily and weekly caps, one browser task at a time, human pacing in working hours, and a 72-hour circuit breaker on any checkpoint or warning.
- **Readable resumes.** The fit engine never publishes a PDF that is over budget, splits an entry, or uses type under 10.5 pt or margins under 0.7 in. It cuts content instead.
- **Local data, Keychain secrets.** Secrets never enter files, logs, prompts or the database. `pnpm secrets:scan` checks all of these.

## Requirements

| Requirement                                                                                                                     | Why                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| macOS with Google Chrome                                                                                                        | The worker drives a dedicated Chrome profile; services run as LaunchAgents; secrets live in Keychain. |
| Docker (Docker Desktop, or `brew install colima docker docker-compose && colima start`)                                         | Postgres 17 on `127.0.0.1:5442`                                                                       |
| `brew install node pnpm typst poppler`                                                                                          | Node ≥ 24, pnpm 12, Typst for resumes, poppler for PDF checks                                         |
| [Claude Code](https://docs.claude.com/en/docs/claude-code/overview), signed in to a claude.ai plan, **or** an Anthropic API key | Every agent runs on Claude                                                                            |
| Optional: a Telegram bot token                                                                                                  | Approvals from your phone                                                                             |
| Optional: a [Monid](https://monid.ai) API key                                                                                   | Paid email finding, for top matches only                                                              |

## Quick start

```bash
git clone https://github.com/shaansundar/head-hunter.git
cd head-hunter
pnpm i
pnpm db:up && pnpm hh db:migrate
claude                       # once: /login with your claude.ai account, then exit
pnpm hh doctor               # everything required should be green
pnpm dev                     # dashboard on http://127.0.0.1:3737, plus the worker
```

To use an API key instead of Claude Code, run `pnpm hh secret:set ANTHROPIC_API_KEY`, then `pnpm hh llm:provider api`.

### Connect the optional pieces

1. **Gmail** (no Google Cloud credentials needed):
   - With the worker stopped, run `pnpm hh browser:login gmail`. Sign in in the Chrome window that opens, wait for your inbox, then press Enter in the terminal.
   - Headhunter then reads and sends mail through that Gmail screen. Keep Gmail's display language in English.
   - To prove sending works, untick dry run for `self_email` in Settings, then run `HH_DRY_RUN=false pnpm hh gmail:check --send-test`. It emails you twice.
   - The Gmail API also works if you have an OAuth client: `pnpm hh gmail:auth --client …`.
2. **Telegram:** create a bot with @BotFather, run `pnpm hh telegram:link --token <token>`, then send `/start` to the bot.
3. **Logged-in sites:** run `pnpm hh browser:login linkedin`, and the same for `naukri`, `instahyre` and `cutshort`. Sign in, then close the window. The worker shares this Chrome profile, so stop it first.
4. **Monid:** run `pnpm hh secret:set MONID_API_KEY`, then `pnpm hh monid:setup`. Headhunter caps spend at $25 a month by default; set a budget in the Monid app as well.

### Run it unattended

```bash
pnpm build
pnpm hh service install      # LaunchAgents local.headhunter.web and local.headhunter.worker
pnpm hh service status
pnpm hh service logs
```

The services start at login, restart on a crash, and wait for Docker and Postgres (starting Colima if it's installed). `pnpm hh service uninstall` removes them. After changing code, run `pnpm build` again and restart the services.

## Using it

### First session

1. **Profile.** The first question is your resume. While you pick the file, Headhunter reads your LinkedIn profile in its Chrome window; it also works from the resume alone. Then it asks only what's unclear, plus a few questions about the roles you want. On the keyboard, letters pick an option and Enter continues; you can always skip or answer in your own words.
2. **Tracks.** Ask for role proposals, review their evidence and gaps, and approve the ones you want. Use **New vertical** to describe a role of your own.
3. **Resume Studio.** Check the master resume. It shows everything, with no page limit, because only the one-page resumes tailored to each job are ever sent. Pick a template: **ATS plain** (the default), **Clean**, **Modern**, **Compact** or **Academic**. You can also upload a designed resume to have its look recreated.

From then on, discovery runs on its own. Top (tier-A) matches get a package waiting in the **Inbox**: a tailored resume, a cover letter if one is needed, and form answers.

### Every day

- **Morning digest** (08:30, by email and Telegram): yesterday's applications, new top matches, replies, anything waiting for you, and the Supervisor's plan.
- **Inbox:** approve, edit or reject packages and outreach drafts. The keys are `j`/`k` to move, `a` to approve, `r` to reject (with a reason that teaches the scorer) and `e` to edit.
- **Tasks:** when a form needs something only you can answer, or a CAPTCHA appears, you get a task. The step resumes once you're done.
- **Mission Control:** caps, spend, queues, agents and alerts.
- **Analytics:** funnels by track and source, reply rates, time to response, cost per application (`pnpm hh costs`) and how often the scorer agrees with you.

### Safety switches

| Switch            | How                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Stop everything   | The kill-switch button, Telegram `/pause`, or `pnpm hh pause` (then `pnpm hh resume`)                 |
| Prove it works    | `pnpm hh drill` pauses, checks that every outward action is blocked, then restores the previous state |
| Dry run           | `HH_DRY_RUN=true` by default. Lift it per channel in Settings, with approvals still on                |
| Autopilot         | Per channel, offered only after 20 approvals with ≤ 10% edits; it switches itself off on any incident |
| LinkedIn breaker  | `pnpm hh breaker:ack linkedin` after you've checked the account                                       |
| Rebuild a package | `pnpm hh repackage <applicationId>` before it is applied                                              |

### Backups

The worker backs up Postgres nightly to `~/.headhunter/backups`, keeping 14 copies. `pnpm hh db:backup` makes one now, and `pnpm hh db:restore --yes` restores the latest. Artifacts (PDFs and screenshots) live in `~/.headhunter/artifacts`; back them up with Time Machine.

### Claude usage

On Claude Code, a run costs nothing beyond your plan, and the plan's usage limits are the budget. Scoring runs on Sonnet and email triage on Haiku; tailoring, auditing, outreach and applying use Opus (Settings → Models). When a limit is hit, model work pauses until the reset and then resumes, so nothing is lost. `pnpm hh llm:status` shows the provider, the login and current usage.

## Configuration

- **Location policy.** The defaults suit an India-based candidate: onsite or hybrid only in Bengaluru, and otherwise remote roles open to India. This lives in the `location_policy` setting (defaults in `packages/core/src/settings.ts`). Change the home base, allowed metros and accepted remote regions to match your situation.
- **Timezone.** Schedules (digest, quiet hours, backups) use `Asia/Kolkata`, set in `packages/core/src/time.ts`.
- **Caps and models.** Daily and weekly caps, quiet hours, per-agent models and effort, and spend limits are all in Settings, stored in Postgres.
- **Data directory.** `~/.headhunter/` by default (`HH_DATA_DIR`). It holds artifacts, logs, backups and the Chrome profile.
- **Secrets.** Use `pnpm hh secret:set <NAME>`, which writes to Keychain (service `headhunter`). An environment variable of the same name overrides Keychain.

`pnpm hh doctor` checks every dependency and integration, and prints the fix for each failing check.

## Development

```bash
pnpm check                                   # typecheck + Biome lint + Vitest (must pass)
pnpm exec vitest run <path>                  # one test file
pnpm exec vitest run --project integration   # Postgres-backed *.int.test.ts (needs pnpm db:up)
pnpm e2e                                     # Playwright in real Chrome against a production build
pnpm range                                   # the practice range: mock ATS, LinkedIn and Gmail pages
pnpm eval <agent>                            # golden sets in fixtures/evals (real model calls)
pnpm secrets:scan                            # secrets in the repo, logs and database
```

Tests never touch real accounts or spend quota:

- Unit and integration tests use a separate `headhunter_test` database and a temporary data directory.
- Agent tests run the real Anthropic SDK against a scripted transport (`MockAnthropic`), or the Claude Code provider against `FakeClaudeCode`.
- Browser tests run against the practice range, which mocks ATS forms, LinkedIn and Gmail.

```
apps/
  web/        Next.js dashboard and API
  worker/     queues, cron, agents, browser, Telegram bot
  cli/        the `hh` operator CLI
packages/
  core/       schemas, state machines, settings, ActionGateway
  db/         Drizzle schema, migrations, repositories, queue, events
  llm/        Claude Code and API providers, tracing, cost, usage limits
  agents/     agent definitions (prompts in packages/agents/prompts)
  browser/    Playwright profile, pacing, site adapters, detectors
  sources/    job board and ATS connectors, filters
  resume/     RMD parser, Typst templates, fit engine, ATS lint, diff and merge
  integrations/ Gmail, Telegram, Monid, Keychain
fixtures/     practice-range forms, recorded postings, eval sets
docs/         SPEC, PLAN and architecture decision records
```

## Documentation

- [`docs/SPEC.md`](docs/SPEC.md): what the system does, in detail. References like "SPEC §9.5" point here.
- [`docs/PLAN.md`](docs/PLAN.md): the build order, phases 0–11, and how each was verified.
- [`docs/adr/`](docs/adr): architecture decision records, such as the Claude Code provider, Gmail through the browser and readable resumes.
- [`CLAUDE.md`](CLAUDE.md): commands, architecture and invariants for contributors, including AI coding agents.

## Contributing

Issues and pull requests are welcome. Before opening a PR:

1. Run `pnpm check`, and `pnpm e2e` if you touched the dashboard or the browser.
2. Keep the invariants in [`CLAUDE.md`](CLAUDE.md). In particular, outward actions go only through the gateway, and no test may have a real side effect.
3. If you change the design, update `docs/SPEC.md` in the same PR and add an ADR in `docs/adr/`.
4. New LLM code must work on both providers (Claude Code and API).

Please report security issues privately via GitHub's "Report a vulnerability", not in a public issue.

## Responsible use

Headhunter acts in your name. Please use it carefully:

- **Site terms.** Automating LinkedIn and some job sites may break their terms of service and can get an account restricted. The built-in caps, pacing and breaker reduce that risk; they don't remove it. Use it at your own risk.
- **Review before you send.** Applications and messages go out under your name. Keep approvals on until you trust what it sends, and never use it for bulk or unsolicited messaging.
- **What leaves your machine.** Resume text, job descriptions and drafts are sent to Anthropic for the agents. Contact lookups go to Monid if you enable it. Nothing else does.
- **No guarantees.** Agents make mistakes. The truth audit and approvals exist to catch them, but you're responsible for what you submit.

## License

[MIT](LICENSE). The fonts in `packages/resume/fonts` (Inter, Source Sans 3, IBM Plex Sans, EB Garamond) are under the SIL Open Font License; each font folder includes its `OFL.txt`.
