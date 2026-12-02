# Headhunter: System Specification

| | |
|---|---|
| Status | Draft v1. Approved scope from the intake Q&A on 2026-11-30, not yet implemented |
| Owner | Single user (the candidate), running locally on their Mac |
| Companion docs | [`PLAN.md`](./PLAN.md) is the phased build plan. [`../CLAUDE.md`](../CLAUDE.md) has the working rules for agents |

## 0. Summary

Headhunter is a personal, local-first agent system that works as the candidate's full-time headhunter. It:

1. **learns the candidate's career** from their resume and their own LinkedIn profile, asking only what those leave unclear (a questionnaire in the dashboard);
2. **works out which roles they can realistically pivot into** ("tracks"), with evidence and gaps;
3. **hunts continuously** across ATS boards, remote boards, LinkedIn and Indian job sites, then filters by location and eligibility and ranks every posting;
4. **tailors a resume, cover letter and answers per job**, using a Typst-based Resume Studio that never produces a broken layout and never fabricates;
5. **applies** through browser automation, with an approval queue that can graduate to autopilot;
6. **finds the hiring manager and recruiter** and reaches out over LinkedIn (a real browser at human pace) and Gmail, with follow-ups;
7. **makes sure each application went through**, using confirmation-page evidence, confirmation emails, portal checks and escalation;
8. **reports everything** in a dashboard, through a Telegram bot, and in a daily email digest.

The system is "done" when the candidate can leave it running and each morning finds: newly approved tracks working, 5 to 10 strong applications submitted and confirmed, hiring managers contacted, replies triaged, interview invites flagged, and nothing sent that they would not have sent themselves.

## 1. Decisions locked during intake

| Topic | Decision |
|---|---|
| Users | Single user, local-first on this Mac. No auth, tenancy or billing. |
| Autonomy | **Approval first, autopilot later.** Agents prepare everything and the user approves. Each channel has its own autopilot toggle with daily caps. |
| Markets | **Onsite/hybrid only in Bengaluru.** Everything else must be **fully remote** and open to an India-based candidate, preferably with employers in **Europe, UK, Middle East and South-East Asia**. US remote roles count only if they hire people based in India. |
| LinkedIn | **Real browser at human pace**: a dedicated persistent Chrome profile, strict caps, randomized timing, auto-pause on any warning. The user accepts the risk of account restriction. |
| Stack | **TypeScript monorepo**: Next.js dashboard, Node worker, Claude Agent SDK (Claude Code) with the Anthropic TS SDK as a fallback, Playwright, Drizzle and Postgres. |
| Hosting | **This Mac only.** Postgres runs in Docker. Web and worker run as user LaunchAgents. |
| Agent loops | **Claude Code sessions on the owner's claude.ai plan** (Agent SDK, ADR 005) by default, or self-hosted Messages API loops with an API key. Deterministic code handles orchestration around them. |
| Paid data | **Free sources first.** Monid (pay-per-call; gives access to Apollo, Hunter, ContactOut and others) is used only when the free routes fail, under a hard budget. |
| Resume | Parse the uploaded resume into a structured master profile. **Typst is the core engine and editing is in Markdown.** The dashboard has an editor with live PDF preview and a raw-Typst escape hatch. |
| Page fit | **Hard page budget with auto-fit.** A PDF with overflow, orphaned headings or split entries is never published. |
| Templates | **The candidate's current design recreated as a Typst template, plus a gallery** (ATS-plain, modern, compact, academic). |
| Versions | **A master plus forks with diffs** (master, then track master, then job fork). Push hunks back up, rebase forks, and freeze every submitted PDF. |
| Email | **Personal Gmail through its own screen** in the Headhunter Chrome (ADR 006), for sending outreach and reading confirmations, OTPs and replies. The Gmail API (OAuth) remains an optional backend. |
| Notifications | **Dashboard inbox, Telegram bot and a daily email digest.** |
| Pace | **Quality first: about 5 to 10 applications a day.** Autopilot only for scores of 75 or more, with deep tailoring and hiring-manager outreach for every application. |

## 2. Goals, non-goals and success metrics

### Goals
- G1. A career knowledge base the system can cite, built through conversation and kept current by the work itself.
- G2. Pivot tracks the user approves, each with its own resume master and search strategy.
- G3. Continuous, de-duplicated job discovery, with hard filters for location and eligibility.
- G4. Tailored application packages that are truthful, fit the page, read well to ATS, and are approved by the user (or auto-approved within policy).
- G5. Reliable submission with evidence that each application went through.
- G6. Respectful, capped, personalized outreach to hiring managers and recruiters, with follow-ups.
- G7. One place to see, steer and audit everything, plus a phone channel (Telegram).

### Non-goals (v1)
- Multiple users, SaaS deployment, billing.
- High-volume "spray and pray" applying.
- Solving CAPTCHAs automatically. CAPTCHAs are handed to the human.
- Interview coaching and scheduling automation (a later phase: §21).
- Training custom models. "Learning" here means memory, feedback exemplars and rule tuning.

### Success metrics (measured in Analytics)
| Area | Metric | Target |
|---|---|---|
| Intake | Master profile completeness | ≥ 90% of schema fields; ≥ 3 tracks approved in the first session |
| Discovery | New eligible postings per week | ≥ 50 across active tracks |
| Discovery | Dedupe precision | ≥ 98% (spot-checked) |
| Scoring | Agreement with the user's approve/skip | ≥ 80% after 2 weeks |
| Packaging | Fit pass rate, fabricated claims | 100% fit; 0 unsupported claims shipped |
| Applying | Unassisted success on Greenhouse/Lever/Ashby | ≥ 90% |
| Applying | Submissions with confirmation evidence | ≥ 95% |
| Outreach | Hiring-manager reply rate (email) | ≥ 15% |
| Safety | LinkedIn restrictions, duplicate applications, unapproved sends | 0 |

## 3. Operating principles (hard invariants)

1. **Truthful by construction.** Every claim in a resume, letter, answer or message must trace to a *fact* in the knowledge base. Agents may rephrase, select and emphasize facts. They must never invent employers, titles, dates, degrees, certifications, metrics or skills. A separate Truth Auditor pass enforces this (§9.8).
2. **One gateway for side effects.** Anything that touches the outside world goes through `ActionGateway.execute()`: submitting an application, sending an invite, DM or email, a paid Monid call, creating an account. The gateway checks, in order: kill switch, channel mode, approval, caps, quiet hours, idempotency, and dry-run. It then performs the action and writes `action_log`. No other code path performs side effects.
3. **Idempotent everywhere.** Every side effect carries a deterministic idempotency key (for example `apply:{postingId}`, `li-invite:{contactId}`, `email:{threadId}:{step}`). A retry can never double-apply or double-send.
4. **Human in the loop by default.** Channel modes are `off`, `draft`, `approve` and `autopilot`. Every channel starts at `approve`. Graduation to autopilot is something the system can propose but only the user can switch on.
5. **Human pace for anything account-bound.** LinkedIn, Naukri and other logged-in sites run one action at a time on randomized delays, within daily and weekly caps. A circuit breaker trips on any warning sign.
6. **Evidence or it didn't happen.** Every submission and send stores proof: screenshot, final URL, email message ID, or form snapshot.
7. **Local and private.** All data stays on the Mac (Postgres plus `~/.headhunter`). Secrets live in macOS Keychain. External calls go only to Anthropic (through the local Claude Code, or the API), job sources, Gmail, Telegram and Monid.
8. **Dry-run first.** `HH_DRY_RUN=true` is the default in development. In dry-run, the gateway does everything except the final irreversible step and records `dry_run=true`.

## 4. System overview

```mermaid
flowchart LR
  subgraph Mac["This Mac (local)"]
    subgraph Web["apps/web: Next.js dashboard and API (127.0.0.1:3737)"]
      UI[Dashboard UI] --- API[Route handlers / server actions]
      API --- SSE[SSE stream]
    end
    subgraph Worker["apps/worker: long-running Node process"]
      SCHED[pg-boss cron scheduler] --> Q[(pg-boss queues)]
      Q --> ORCH[Stage handlers / state machines]
      ORCH --> AGENTS[Agent runtime: Messages API loops]
      ORCH --> GW[ActionGateway: policy, caps, idempotency]
      GW --> BROWSER[Browser runtime: Playwright + persistent Chrome profile]
      GW --> GMAIL[Gmail client]
      GW --> MONID[Monid client]
      ORCH --> TG[Telegram bot: grammY long-poll]
      ORCH --> RESUME[Resume engine: Typst CLI]
    end
    PG[(Postgres in Docker)]
    FS[(~/.headhunter: artifacts, logs, backups, chrome-profile)]
    KC[[macOS Keychain]]
  end
  API <--> PG
  ORCH <--> PG
  PG -- LISTEN/NOTIFY --> SSE
  AGENTS -->|Claude Code / HTTPS| ANTH[Anthropic: Claude Code on the claude.ai plan, or the API]
  BROWSER --> SITES[LinkedIn / ATS forms / Naukri ...]
  ORCH -->|HTTPS| SRC[Job source APIs and feeds]
  GMAIL --> GAPI[Gmail screen in the Chrome profile, or the Gmail API]
  TG --> TAPI[Telegram API]
  MONID --> MAPI[api.monid.ai]
  Worker --> FS
  Worker --> KC
```

**Process model**
- **Postgres** is the single source of truth: domain tables, the pg-boss job queue, and LISTEN/NOTIFY for realtime UI updates.
- **web** (Next.js) serves the dashboard and a thin API. It **never** drives the browser or calls external side-effecting services directly. It writes intents to the database and enqueues jobs.
- **worker** runs schedules, queue consumers, agents, the browser, the Telegram bot and the resume compiler. Browser queues have concurrency 1. Other queues run with small, bounded concurrency.
- **CLI `hh`** handles operator tasks: logins, OAuth, doctor, pause, backfills.
- Both long-running services run as **user LaunchAgents**, not LaunchDaemons. A headed Chrome and Keychain access both need the user's GUI session.

## 5. Agent roster

All agents run on the shared runtime (§16). Model is `claude-opus-5-5` by default for every agent and configurable per agent in Settings. **Effort is always set explicitly** (Opus 5.5 defaults to `medium`). "Autonomy" means the side effects an agent may *request*; the gateway decides whether they happen.

| # | Agent | Trigger | Effort | Tools / inputs | Output | Side effects |
|---|---|---|---|---|---|---|
| A1 | **Profile Builder** | Resume upload; LinkedIn/GitHub import | high | PDF as a `document` block; page images; fetched profile text | `MasterProfile` (structured output) plus a master `resume.md` draft and `facts[]` | none |
| A2 | **Profile questionnaire** (ADR 007) | User opens Profile; re-run from Profile | medium | none (structured output: `Reconciliation`, `Interpretation`) | Merged profile, the questions, decisions on free-text answers | none |
| A3 | **Career Strategist** | After intake; weekly; on demand | high | `get_profile`, `market_stats` (DB counts per query), `web_search`/`web_fetch` (server tools) | `RoleHypothesis[]` that become proposed tracks | creates `approval(kind=track)` |
| A4 | **Company Scout** | Weekly per active track | medium | `web_search`/`web_fetch`, `resolve_ats`, `upsert_company` | Target companies with their ATS identified | none |
| A5 | **Eligibility & Fit Scorer** | New postings (hourly, or on demand) | low | none (posting + cached profile/track) | `MatchScore` (§8.6) | none |
| A6 | **Researcher** | Match in tier A (or B on request) | medium | `web_search`/`web_fetch`, `get_company` | `ResearchBrief` | none |
| A7 | **Tailor** | Match approved for packaging (automatic for tier A) | high | `get_facts`, `read_resume`, `apply_resume_patch`, `compile_and_fit`, `ats_lint`, `get_research`, `get_posting` | Job fork revision, cover letter, `AnswerSet` | none |
| A8 | **Truth Auditor** | After every Tailor/Outreach output | high | none (facts plus candidate text in context) | `AuditReport` (unsupported claims, severity) | blocks publishing on failure |
| A9 | **Applicant** | Application approved (or autopilot) | medium | Browser form tools (§10.3), `get_fact`, `answer_question`, `ask_user`, `read_otp_email`, `submit_application`, `abort` | Submission plus evidence | `application.submit`, `account.create` |
| A10 | **Contact Finder** | Package approved, or application submitted | medium | `linkedin_hiring_team`, `linkedin_people_search`, `linkedin_profile`, `web_search`, `email_patterns`, `monid_find_email`, `monid_verify_email`, `upsert_contact` | Ranked contacts per application | `monid.call`, LinkedIn reads |
| A11 | **Outreach Writer** | Contacts ready; follow-up due | medium | `get_research`, `get_contact`, `get_application`, `get_thread` | Drafts per channel and step (variants) | creates `approval(kind=outreach)` |
| A12 | **Inbox Triage** | Each new Gmail message in scope | low | none | `EmailClassification` plus entity link and extracted data (OTP, interview times) | status transitions |
| A13 | **Supervisor** | Daily at 07:30 IST; on alerts | high | `metrics`, `list_stuck`, `list_pending`, `budgets`, `propose_action` | `DailyPlan` plus the brief for the digest | self-tuning within limits (§6.7), otherwise approvals |
| A14 | **Template Designer** | User uploads a design to recreate | high | `compile_template`, `render_png`, `visual_diff`, vision on the original pages | A Typst template that meets the contract (§9.3) | none |
| A15 | **Vertical Planner** (ADR 010) | Owner describes a role under Tracks → New vertical | medium | `market_stats`, `web_search`/`web_fetch` (server tools) | `VerticalPlan` (findings and questions), then `VerticalDraft` (follow-ups once, then a `RoleHypothesis` or additions to an existing track's search) | none (confirming creates an active track) |

## 6. Orchestration

### 6.1 Pipeline

```
sources ─► ingest ─► normalize/dedupe ─► hard filters ─► eligibility+score (batch)
   ─► tier A/B shortlist ─► research ─► package (tailor → fit → audit → answers)
   ─► APPROVAL ─► apply (browser) ─► verify (page → email → portal → human)
   ─► contacts ─► outreach drafts ─► APPROVAL ─► send (LinkedIn/email) ─► follow-ups
   ─► inbox triage ─► status updates ─► analytics/learning ─► supervisor
```

### 6.2 Queues (pg-boss)

| Queue | Concurrency | Notes |
|---|---|---|
| `source.sweep` | 4 | One job per (source, company/query). Uses the singleton key so a sweep never runs twice at once. |
| `job.ingest` | 8 | Normalize, fingerprint, upsert posting and sighting. |
| `job.filter` | 8 | Deterministic hard filters (§8.5). |
| `scoring.batch.submit` / `.poll` | 1 | Hourly scoring (ADR 009): on Claude Code, groups unscored matches (≤ 10 per track) into `scoring.group` jobs; on the API, builds Message Batches and polls them. Matches already queued are skipped; ones stuck queued for 2 hours with nothing scoring go back to pending. |
| `scoring.group` | 1 | Claude Code provider: one call scores a group of ≤ 10 postings of one track. |
| `job.score.now` | 2 | Synchronous scoring for user-triggered or urgent postings. |
| `match.research` | 2 | A6 |
| `package.build` | 2 | A7, then fit, then A8, then answers. Creates an approval. |
| `browser` | **1** | Every browser task: apply, LinkedIn reads and sends, Naukri. Site mutexes sit inside it (§17). |
| `application.verify` | 4 | Delayed checks at +5m, +2h, +24h and +48h. |
| `contacts.find` | 2 | A10. LinkedIn steps are delegated to `browser`. |
| `outreach.draft` | 2 | A11, then A8. Creates an approval. |
| `outreach.send.email` | 1 | Scheduled for the recipient's business hours. |
| `gmail.sync` | 1 | Every 5 minutes (a Gmail search from the last sync time; the History API on the API backend). |
| `inbox.triage` | 4 | A12 |
| `notify` | 4 | Telegram, digest, dashboard inbox. |
| `vertical.plan`, `vertical.draft`, `vertical.finish` | 1 | A new vertical on request (ADR 010): A15 plans and drafts; finish activates the track, matches known postings, then queues a source sweep and scoring. |
| `supervisor.daily`, `strategy.weekly`, `digest.daily`, `backup.nightly`, `health.check` | 1 | Cron |

The default timezone for schedules is **Asia/Kolkata**. If the Mac was asleep, missed cron windows are skipped rather than replayed in a burst.

### 6.3 State machines

Implement as explicit transition tables in `packages/core`. Every transition writes a timeline event.

**Posting**: `discovered → filtered_out | eligible → scored → shortlisted | archived → closed`

**Application**:
```
draft → packaging → package_ready → pending_approval → approved → queued → in_progress
  → submitted → confirmed → responded → interviewing → offer | rejected | ghosted | withdrawn
in_progress → needs_human → queued        (after the human task is resolved)
in_progress → failed → queued (retry ≤ 2) | abandoned
pending_approval → rejected_by_user        (the reason feeds learning)
in_progress → queued                       (the gateway deferred the submit: caps or quiet hours; nothing was sent)
approved → packaging                       (`hh repackage`: rebuilt before applying, then approved again; ADR 011)
```

Dry runs never move an application past `approved`. They record a `dry_run` event with evidence: the filled form as a screenshot, plus the values.

**Outreach message**: `draft → pending_approval → approved → scheduled → sent → (accepted, for invites) → replied | no_reply → followup_due → closed`, plus `cancelled` (on a reply, a rejection, or do-not-contact).

**Human task**: `open → notified → resolved | expired`

### 6.4 Channel modes and autonomy

| Channel | Default mode | Autopilot eligibility |
|---|---|---|
| `apply` | approve | Tier A (score ≥ 75), eligibility `eligible`, no unresolved questions, the audit passed, fit passed, and the ATS is in the "proven" list (≥ 10 successful unassisted runs) |
| `linkedin_invite` | approve | Contact role is hiring manager or recruiter, and the contact is linked to an application that was submitted or approved |
| `linkedin_dm` | approve | Follow-up to an accepted invite, step ≤ 2 |
| `email_outreach` | approve | Verified email, step 1 or a follow-up ≤ 2, no prior reply |
| `account_create` (ATS portals) | approve | Never autopilot in v1 |
| `monid` | autopilot within budget | Per-call cap and monthly budget |

**Graduation**: the Supervisor proposes autopilot for a channel after ≥ 20 consecutive approvals in that channel with an edit rate ≤ 10% and zero rejections for quality reasons. The user flips the switch. Any incident (bounce spike, LinkedIn warning, user rejection with reason `wrong`) drops the channel back to `approve` and notifies the user.

### 6.5 Caps and pacing (defaults, editable in Settings)

| Action | Cap | Pacing |
|---|---|---|
| Applications submitted | 10/day, 50/week; ≤ 2 per company per 30 days; never the same posting twice | Spread across 10:00–20:00 IST, at least 20 minutes apart |
| LinkedIn connection invites | 15/day, 80/week | 09:00–21:00 IST, 45–180 s jittered gaps, random idle windows |
| LinkedIn messages | 25/day | as above |
| LinkedIn profile views | 60/day | as above |
| LinkedIn searches | 30/day | as above |
| Cold emails (step 1) | 15/day; ≤ 3 per recipient domain per day | Recipient business hours, Tuesday to Thursday preferred |
| Follow-up emails | 20/day; at most 2 follow-ups per thread | Days +4 and +10 after the previous step; cancelled on any reply |
| Monid spend | $25/month, $0.25/call (and mirrored in Monid workspace budget controls) | Only after the free routes fail |
| Claude API spend | $20/day soft cap, warning at 80% | Non-critical queues (scouting, research) pause at the cap. Applying of approved items continues. |

**Kill switch**: `hh pause`, a dashboard button, or the Telegram command `/pause` sets `settings.global_pause=true`. The gateway then blocks every action and the worker drains to idle.

### 6.6 Human tasks

These open a `human_tasks` row and send a notification on every enabled channel:
- `captcha` / `login`: the browser keeps the page open for up to 30 minutes. The Telegram message tells the user to finish the step in the Headhunter Chrome window on the Mac. On timeout the run is abandoned and rescheduled.
- `question`: an unknown form question, or a low-confidence answer. The user can answer by Telegram reply or in the dashboard. The answer goes into the `question_bank` and the run resumes.
- `verify`: no confirmation within 48 hours. The user checks manually.
- `otp`: only if reading the code from Gmail fails.

### 6.7 Supervisor self-tuning limits

The Supervisor **may do without approval**: adjust search keywords or synonyms within an approved track, pause or resume a failing source, re-queue stuck jobs, schedule follow-ups, and rebalance scoring thresholds by ±5. These limits are enforced in code (`applySupervisorAction`), whatever the plan asks: at most 3 keyword changes per track per day, thresholds clamped to ±5 from the current value (tier A within 60–90, tier B within 45–80, B below A), and only applications stuck for more than 6 hours requeued. Any other action becomes `approval(kind=supervisor)`.

**Autopilot graduation and demotion.** A channel is proposed for autopilot after ≥ 20 approvals in 60 days with ≤ 10% edited and no quality rejections (reason chips `wrong role`, `seniority` or `other`). Incidents switch it back to approve mode immediately: a breaker trip demotes the LinkedIn channels, and an uncertain submit demotes `apply`; the Supervisor also checks daily. **It needs approval to**: create, pause or retire tracks; change caps or channel modes; add companies to the blocklist; or change templates.

## 7. Career intelligence

### 7.1 Knowledge base

`facts` is the atomic, citable unit. Kinds include `experience`, `achievement`, `skill`, `education`, `certification`, `project`, `publication`, `award`, `story` (STAR), `preference`, `logistics`, `link` and `constraint`. Every fact has a `source` (resume, interview, linkedin, github, user_edit, inferred), a `confidence`, a `verified` flag (the user confirmed it), and a `supersedes_id` for history.

`MasterProfile` is a *view* assembled from facts: basics, experiences with achievement facts, skills by category with proficiency and years, education, projects, links, and logistics.

**India-specific logistics facts** (Naukri and many Indian ATS forms ask for these): current CTC, expected CTC, notice period, earliest start date, current location, willingness to relocate (no), reason for change. **Remote-abroad logistics**: work authorization ("India citizen, no visa needed for remote/contractor"), preferred engagement (full-time employee, EOR, or contractor), timezone overlap, and the salary currency per region. EEO and demographic answers are stored as the user's chosen defaults (for example "Decline to self-identify").

### 7.2 Intake flow: the profile questionnaire (ADR 007)

A Typeform-like questionnaire in the dashboard, one question per screen, keyboard first:

1. **Resume** (always question 1): PDF, DOCX or TXT. Meanwhile the worker reads the owner's own LinkedIn profile (the profile and its detail pages, as text) in the Headhunter Chrome, through the gateway as `linkedin.profile_view` flagged `ownProfile` (§11.4).
2. **Preparing** (a wait screen with named steps): A1 extracts both sources without writing facts; one A2 reconciliation merges them (items marked `both`, `resume` or `linkedin`) and prepares every question. Everything no question is about is saved at once as confirmed facts.
3. **Questions**, only what needs the owner, in this order: *conflicts* (the sources disagree on a title, employer, date, degree or institution; both values shown), *gaps* (missing dates, overlaps, doubtful single-source items: keep or drop), *logistics* (§7.1 fields neither source has; never EEO), then about 5 *preferences* (roles to target, deal-breakers, company stage, work style, what they want more of). The logistics every application form needs (current and expected pay, notice period, relocation, work authorization; the start date when the notice period isn't known) are always asked when unknown: a standard question is added if A2 leaves one out. Answers apply immediately. Select answers are stored as their option labels (readable by every agent and form, without a code list), and pay as money in whole currency units per year (`{amount, currency}`, or `{min, max, currency}` for a range). A free-text answer is interpreted by A2: for an item it settles a field or keep/drop, or adds one follow-up; for logistics and preferences it becomes the typed value plus a `note` with any conditions (the owner's words are saved meanwhile). A finished questionnaire can be reopened with a missed question (`reopenWithQuestions`).
4. **Review**: the merged profile with the answers applied; confirming writes the held items (dropped ones left out, skipped ones unconfirmed).
5. **Next**: A3 proposes tracks (§7.3) from the finished profile.

**Question widgets** (`QWidget`): `single_select`, `multi_select`, `scale(1–5)`, `short_text`, `long_text`, `number{unit}`, `money_range{currency}`, `date`. Each always offers "skip" and "I'd rather explain". The questionnaire is resumable and can be run again from Profile.

Other agents raise **knowledge gaps** later (for example the Tailor needs a metric for a bullet, or a form asks something unknown). These arrive as human tasks.

### 7.3 Pivot strategy (A3)

`RoleHypothesis`:
```ts
{
  title: string;                     // e.g. "Solutions Engineer (Data Platforms)"
  family: string;                    // role family for grouping
  seniority: "IC2"|"IC3"|"IC4"|"IC5"|"M1"|"M2"|...;
  pivotDistance: "lateral"|"adjacent"|"stretch";
  whyFit: string;                    // narrative, cites fact IDs
  transferableEvidence: FactId[];
  gaps: { skill: string; severity: "minor"|"major"; mitigation: string }[];
  marketSignal: { postings30d: number; regions: Record<string, number>; sampleTitles: string[] };
  search: { titles: string[]; keywords: string[]; exclude: string[]; seniorityTerms: string[] };
  compBand?: { currency: string; min: number; max: number; basis: string };
  resumeAngle: string;               // how the track master should be framed
}
```
`marketSignal` is grounded in the system's own posting database (`market_stats` tool) plus web research. The user approves a hypothesis, which creates a `track` and forks a **track master resume** from the global master. Weekly, A3 reviews each track's funnel (postings, then shortlisted, applied, replies, interviews) and proposes keeping, tuning, adding or retiring tracks.

**Track hygiene (ADR 008).** One A3 run at a time: the dashboard's request (`requestTrackProposals`) is refused while one is queued or running, and the weekly cron skips. With no tracks it asks for an initial set; once tracks exist, a request is a review (the button says "Review tracks"). A proposal for a role an existing track already covers (`sameRole`: the role words of the titles, ignoring seniority and domain qualifiers) is dropped, and exclusion keywords about place or work mode ("onsite", "hybrid", "relocation") are removed from proposed and tuned searches, since the location policy (§7.4) decides those. A3 must cover the owner's `target_roles` where the facts support them (saying which it left out) and never propose a role that hits a `deal_breakers` entry. A paused or retired track's own searches turn off and its pending matches aren't scored.

**A new vertical on request (ADR 010).** The owner can describe a role in their own words (Tracks → New vertical).
- A15 checks it against the facts, the tracks and the market, then prepares 2 to 5 questions.
- Code adds two questions when they apply: widen an overlapping track or start a separate one, and whether to hunt anyway when the fit is weak. A no to the weak-fit question stops the vertical.
- After the answers, the draft may ask one or two follow-ups once, then returns a `RoleHypothesis`, or the additions to the overlapping track's search.
- A draft that duplicates an existing track (`sameRole`) brings in the overlap question first.
- The review screen is the approval. Confirming creates the track as active with `origin: "owner"` and forks its master resume (or widens the existing search, new titles first). It then matches open postings already found in the last 30 days and queues a sweep and scoring.
- The Strategist never recommends retiring an owner-requested track as a duplicate.

### 7.4 Location policy (encoded in settings, enforced by filters and the scorer)

```yaml
home_base: { city: Bengaluru, country: IN, tz: Asia/Kolkata }
onsite_or_hybrid:
  allowed_metros: [Bengaluru]           # aliases: Bangalore, Whitefield, Electronic City, Outer Ring Road...
remote:
  accept_if_open_to: [IN, APAC, Asia, EMEA+IN, Worldwide, "IST overlap"]
  preferred_employer_regions: [Europe, UK, Middle East, SEA]   # score boost
  also_accept: [US]                      # only if the role is open to India-based staff (EOR/contractor ok)
  reject_if: country-restricted remote that excludes India ("Remote - US only", "must reside in EU", ...)
  min_tz_overlap_hours: 3                # with IST, for roles that state synchronous hours
relocation: false                        # open question O1
```

### 7.5 Learning loop

- **Verdicts**: every approve, reject or skip in the inbox is stored with a reason chip (`wrong role`, `seniority`, `company`, `location`, `comp`, `already applied`, `other`). The latest N verdicts per track become few-shot exemplars for the scorer, placed after the cache breakpoint.
- **Edits**: user edits to tailored resumes and messages are diffed and summarized into *style notes* per channel ("never use 'passionate'", "lead with metrics"). These go into the Tailor and Writer prompts.
- **Outcomes**: replies, interviews and rejections per track, source, template and message variant feed the Analytics view and the Supervisor's proposals.
- **Question bank**: every answered form question is normalized and reused.

## 8. Job discovery

### 8.1 Strategy

There are two complementary nets:
1. **Company watchlist.** The Company Scout (A4) builds a per-track list of target companies: remote-first employers in the preferred regions, and Bengaluru employers. It resolves each company's ATS and then polls the ATS public API directly. This gives the highest-quality data and the easiest applications.
2. **Market sweeps.** Remote boards, LinkedIn job search, Indian boards and the Hacker News hiring threads catch companies the watchlist doesn't know about. New companies found this way are added to the registry.

### 8.2 Sources (free first; verify endpoints at implementation, since unofficial endpoints change)

| Source | Method | Markets | Cadence |
|---|---|---|---|
| Greenhouse boards | `GET https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` | all | 6 h per company |
| Lever | `GET https://api.lever.co/v0/postings/{site}?mode=json` (EU: `api.eu.lever.co`) | all | 6 h |
| Ashby | `GET https://api.ashbyhq.com/posting-api/job-board/{name}?includeCompensation=true` | all | 6 h |
| SmartRecruiters | `GET https://api.smartrecruiters.com/v1/companies/{id}/postings` | EU/ME | 12 h |
| Workable | public account jobs endpoint on `apply.workable.com` | EU/ME | 12 h |
| Recruitee / Personio | `{c}.recruitee.com/api/offers/` and `{c}.jobs.personio.de/xml` | EU | 12 h |
| Workday | CXS `POST https://{tenant}.wd{n}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs` | all | 12 h |
| Remote boards | RemoteOK API, Remotive API, Himalayas API, Jobicy API, WeWorkRemotely RSS, Arbeitnow API | remote | 3–6 h (respect each board's terms and attribution) |
| HN "Who is hiring" | Algolia HN API (monthly thread plus comments) | remote/global | daily |
| LinkedIn jobs | Guest jobs search endpoint (no account) for discovery, one search per active track, queued 2 minutes apart (a burst gets HTTP 429). The logged-in browser only for job detail pages, "Meet the hiring team" and Easy Apply | all | 2×/day, human pace |
| Naukri, Instahyre, Cutshort | Logged-in browser at human pace | Bengaluru | 1×/day |
| Wellfound | Logged-in browser (strong bot protection, best effort) | remote/Bengaluru | 1×/day |
| Monid (optional) | Discover job-search endpoints (for example an Apify LinkedIn/Indeed scraper) | gap filling | only if a track is starved of postings, within budget |

Every connector implements `JobSource { id; sweep(ctx): AsyncIterable<RawPosting>; health(): SourceHealth }` and records raw payloads to `job_sightings.raw` for replay and tests.

### 8.3 Company registry and ATS resolution

`resolve_ats(company)` does two things. It probes the known ATS endpoints with slug candidates (domain stem, name variants) and parses the careers page for ATS links and embeds (`boards.greenhouse.io`, `jobs.lever.co`, `jobs.ashbyhq.com`, `myworkdayjobs.com`, `smartrecruiters`, `workable`, `recruitee`, `personio`). It stores `ats_type`, `ats_slug` and `careers_url`. Companies carry `hq_region`, size, stage, `priority` (from track relevance) and `blocklisted`.

### 8.4 Normalization and dedupe

- Normalize the title (lowercase, strip seniority noise, expand abbreviations), the company (registry match by domain or alias), locations (geocode to city and country with a static alias table) and workplace type (`onsite`, `hybrid`, `remote`).
- `remote_scope`: parsed phrases such as "Remote (EMEA)", "Anywhere", "US only", "IST overlap".
- `fingerprint = hash(company_id, title_norm, primary_location_or_remote_scope)`. Sightings from several sources merge into one posting, and the ATS-native sighting is preferred as canonical (it has the best apply URL).
- Near-duplicates (the same role reposted with a new ID) are detected by a fingerprint match within 45 days.

### 8.5 Hard filters (deterministic, before any LLM)

Each filter runs in order and records a reason:
1. company is blocklisted;
2. already applied to this company in the last 30 days (2 or more applications);
3. posting is older than 30 days, or closed;
4. location policy: onsite or hybrid outside Bengaluru goes to `filtered_out(location)`;
5. explicit country-restricted remote that excludes India;
6. language requirement the candidate lacks (for example "fluent German required");
7. track exclusion keywords;
8. seniority out of range (using the track's seniority terms);
9. stated salary below the floor for that market.

Ambiguous cases pass through to the scorer with `eligibility=unclear`.

### 8.6 Eligibility and fit scoring (A5)

Postings are scored every hour (ADR 009), so a match found by a sweep is scored within the hour: on Claude Code (the default) in groups of up to 10 postings of one track per call, results keyed by posting id; on the API provider through **Message Batches** (50% cost). Only matches of active tracks are scored, and a posting is settled once every active track's match is scored. User-triggered scores run synchronously. The prompt layout is cache-friendly (§16.4): stable instructions, then the candidate profile and track, then *[cache breakpoint]*, then the posting.

```ts
MatchScore = {
  eligibility: "eligible"|"ineligible"|"unclear";
  eligibilityReason: string;               // e.g. "Remote, EMEA incl. India; contractor ok"
  score: number;                           // 0–100
  subscores: { trackAlignment: number /*25*/; skillsCoverage: number /*25*/; seniorityFit: number /*15*/;
               domainRelevance: number /*10*/; locationFit: number /*10*/; compFit: number /*5*/; companySignal: number /*10*/ };
  mustHaveGaps: string[]; strengths: string[]; redFlags: string[];
  pivotAngle: string;                      // how to frame the candidate for this job
  keywords: string[];                      // to mirror in the resume (only if truthful)
  confidence: number;                      // 0–1
}
```
**Tiers**: A is ≥ 75 (full package plus outreach). B is 60–74 (packaged on request; approval required even under autopilot). C is below 60 (archived but visible). The `companySignal` subscore includes the boost for preferred employer regions. Scoring calibration uses user verdicts as exemplars (§7.5).

## 9. Resume Studio

### 9.1 Concepts

- **Resume Markdown ("RMD")**: the human- and agent-editable source. It is Markdown with YAML front matter and a small set of conventions. It is parsed into a validated `ResumeAST` (zod) by a purpose-built line parser ([ADR 002](./adr/002-rmd-line-parser.md)).
- **Template**: a Typst project that renders a `ResumeAST` (passed as `data.json`) and meets the template contract (§9.3).
- **Compilation**: RMD plus template plus layout params gives a PDF, a fit report and a lint report. It is content-addressed and cached by `(revision, template, params)`.
- **Document tree**: `master`, then `track` masters, then `job` forks. `letter` documents (cover letters) use the same machinery.

### 9.2 RMD dialect

```markdown
---
name: Full Name
headline: Data Engineer → Analytics Engineering
contact:
  email: you@example.com
  phone: "+91 90000 00000"
  location: Bengaluru, India
  links:
    - { label: LinkedIn, url: "https://linkedin.com/in/you" }
    - { label: GitHub, url: "https://github.com/you" }
template: my-design          # or ats-plain | modern | compact | academic
page_budget: 1               # 1 or 2
style: { density: normal }   # tight | normal | airy; the fitter may override within bounds
---

## Summary
Two to three lines. {#summary}

## Experience
### Senior Data Engineer | Acme Corp {#exp-acme}
:: Bengaluru · Jan 2021 – Present
- Cut pipeline cost 38% by migrating 120 Airflow DAGs to dbt + Snowflake. {#b-acme-1 fact=f_8c1 prio=1}
- Led a 4-person team shipping the self-serve metrics layer used by 300+ analysts. {#b-acme-2 fact=f_8c2 prio=2}

## Skills
- **Languages:** Python, SQL, TypeScript {#sk-lang}

## Education
### B.Tech, Computer Science | Some University {#edu-1}
:: 2014 – 2018
```

Rules:
- `##` is a section and `###` is an entry with `Title | Organization`. A `::` line holds entry meta (location · dates). `-` items are bullets. Inline markup allowed: `**bold**`, `*italic*` and `[links](url)`.
- `{#id key=value}` attributes give a **stable ID** to every section, entry and bullet. They are used for diffs, merges, locks and fit trimming. `fact=` links the item to the knowledge base for the Truth Auditor. `prio=` (1 is highest) guides auto-fit trimming. The editor dims attributes. IDs are added automatically when missing.
- A fenced ```` ```typst ```` block passes through as raw Typst (the escape hatch). The linter warns when it is used.
- The converter **escapes Typst special characters** in all text. Only RMD inline markup becomes Typst markup.

### 9.3 Template contract (Typst)

- Entry `main.typ` reads `json("data.json")` (the ResumeAST) and `sys.inputs` (layout params: `font_size`, `leading`, `margin`, `spacing_scale`).
- It uses only fonts bundled in `packages/resume/fonts` (open-licensed), so server and browser render identically. A recreated design whose original font is commercial gets the nearest open font.
- Every entry is wrapped in `block(breakable: false)` so entries never split across pages. Headings are kept with their next block.
- It emits **position markers** for the fit engine, for example:
  `#context metadata((id: entry.id, kind: "entry-start", page: here().page(), y: here().position().y))<hh-pos>` at the start and end of every section and entry, plus the page count via `counter(page).final()`.
- It declares an `ats_safe: bool` in `template.toml` (single column, real text, standard headings).
- Each entry in `data.json` carries its `::` line whole (`meta`) and split (`where`, `when`: the last ` · ` part is the dates when it has a year or "Present"), plus its `section` id, so a template can put the dates on their own line or lead experience with the company. `contact-line` in `hh.typ` packs contact items so a wrapped row never ends or starts with a separator.
- Gallery: `ats-plain` (title and dates, then company and place), `clean` (modelled on the owner's own resume: company first, role beneath, sentence-case underlined headings, no bullet glyphs), `modern`, `compact` (dense by design) and `academic`. The ATS lint treats an entry's title and organisation as one header, so either may come first.
- A compilation's cache key includes a hash of the template's files and `hh.typ`, and the gallery preview is redrawn when that hash changes.

### 9.4 Compile and preview

- **Source of truth**: the Typst CLI in the worker (`typst compile` to PDF, and `typst query main.typ "<hh-pos>"` for the markers). It runs in a temp dir with the bundled fonts (`--font-path`), with a timeout and memory limit.
- **Live preview in the editor**: the server renders SVG pages with the same Typst CLI, template and bundled fonts as the final PDF, debounced on each keystroke (about 50 ms per render). `typst.ts` (WASM) in the browser is an optional later enhancement ([ADR 001](./adr/001-server-svg-preview.md)).
- Output artifacts go to `~/.headhunter/artifacts/{sha256}.pdf` and are recorded in `artifacts`.

### 9.5 Fit engine ("no breaking")

**Page budgets** (ADR 011): a job resume is 1 page (`forkDocument` sets it whatever the parent says). Master and track masters are working copies that are never sent, so they have **no page limit** and render at the template's own size on as many pages as the content needs; their `page_budget` front matter is ignored.

**Checks** (from the position markers and the page count):
- `page_count ≤ page_budget` (none for masters and track masters)
- no entry starts and ends on different pages (should be impossible, but verified)
- no orphaned heading: a section heading whose first entry starts on the next page, or a heading within 8% of the page bottom
- the last page is at least 35% full when `page_budget` is 2 (otherwise tighten to 1 page or expand)
- no overflowing lines: a text-width overflow check, using marker x and y against the content box where available, plus a fallback that measures with `pdftotext -bbox`
- every bullet has at most 3 rendered lines (lint warning)

**Auto-fit ladder** (deterministic first, bounded, and every step is recompiled). Readability comes before fitting (ADR 011): the ladder never goes below **10.5 pt type, 0.7 in margins or 92% of the template's spacing**. A template whose own defaults sit below a floor (`compact`) keeps its defaults and is never shrunk.
1. density: `spacing_scale` down to 0.92 (an `airy` start comes back to 1.0 first)
2. font size: from the template default down to 10.5 pt in 0.5 pt steps
3. margins: down to 0.7 in
4. **content trim**: the Tailor (A7) cuts content when `compile_and_fit` reports `fit_failed`: it drops the lowest-`prio` bullets not linked to the job's must-haves (older roles first), shortens long bullets, and collapses older roles to their title and one line. Locked items are never trimmed. Cuts are patch ops, so they show in the fork's diff.
5. Still failing: status becomes `fit_failed`. The document is never published, and a human task opens with the fit report.

### 9.6 ATS lint

The linter extracts text (`pdftotext`) and checks: reading order matches the AST order; every AST text appears in the extracted text (catching glyph and ligature mapping problems); email, phone and links parse; headings are standard; dates are consistent; there are no images of text; and keyword coverage against the job's `keywords` and `mustHaves` (reported only, never stuffed). **Per-ATS template routing**: Workday, Taleo, iCIMS and SuccessFactors automatically get an `ats_safe` template variant. Greenhouse, Lever and Ashby get the user's chosen design.

### 9.7 Versioning, diffs and merges

- `resume_revisions` is append-only. Each revision records `author` (`user`, `agent:tailor`, `merge`) and a message.
- A fork records `base_parent_revision_id`. The diff view is **ID-aligned** (entries and bullets matched by ID, then a word-level diff inside each) and supports: accept or reject per hunk; *push hunk to parent* (job fork to track master, track master to master); and *rebase* when the parent changes, as a 3-way merge on the AST keyed by ID with a conflict UI.
- `locked: true` on a document, or on an item through the `lock` attribute, blocks agent edits.
- **Freeze**: an application references an immutable `compilation_id` (and so a PDF sha256 and revision). Submitted artifacts are never mutated.

### 9.8 Tailoring and truth audit

The Tailor (A7) receives the posting, research brief, track master, the facts and the user's style notes. It produces a **patch** of AST operations by ID (`reorder`, `rewrite_bullet`, `add_bullet_from_fact`, `drop_bullet`, `drop_entry`, `drop_section`, `edit_summary`, `reorder_skills`; the two drops leave a whole entry or section off the job resume, never experience, education or the summary, and never anything locked), not a free-form rewrite, then calls `compile_and_fit` and `ats_lint`. The Truth Auditor (A8) receives the final text plus the facts and returns `AuditReport { claims: [{text, supportedBy: FactId[] | null, issue?: "unsupported"|"inflated_metric"|"wrong_date"|"title_change"|"skill_not_in_kb", severity}] }`. Any `high` issue returns the work to the Tailor (at most 2 loops), then the package becomes `needs_human`. Before the LLM audit, deterministic rules check every changed node, letter paragraph and drafted answer: fact refs exist, numbers appear in the cited facts, posting keywords and must-have gaps are backed by a cited or skill fact, no skill is added, and titles and dates are unchanged. Their findings are `high` and merge into the same report (ADR 003). The audit fails closed: if it cannot run, nothing is published.

**Package flow** (`package.build`, tier A automatically after scoring for active tracks, tier B on request). The steps:
1. Research brief: A6, cached per company for 30 days.
2. Job fork from the track master.
3. Form questions fetched where the ATS exposes them: the Greenhouse boards API with `?questions=true`, the Lever hosted apply page's embedded question templates, and Ashby's public `ApiJobPosting` GraphQL.
4. Tailor ⇄ audit with fitting. The Tailor trims when deterministic fitting fails.
5. A cover letter as a `letter` document, when the form requires one or the settings say always.
6. The answer set: profile, then logistics and EEO facts, then the question bank, then drafted answers (audited). Legal attestations and low-confidence answers to required questions become human tasks that block the package; answers return to the question bank.
7. `approval(kind=application)`, with the frozen package and the resume PDF on the Telegram card.

User edits to agent drafts (job forks, letters, and later outreach) are recorded and summarized into `style_notes`, which are injected into the writers' context.

### 9.9 Editor UX (dashboard: Resume Studio)

- A three-pane layout: the **outline** (sections, entries, lock toggles, prio badges), the **editor** (CodeMirror 6 with RMD and Typst modes and autocomplete for fact IDs), and the **live PDF preview** with a fit status bar ("1/1 page ✓ · no orphans ✓ · ATS ✓").
- Document switcher for master, tracks and job forks, plus a template picker (gallery and "My design").
- **AI actions** appear as tracked-change suggestions: "Tailor to job…", "Tighten this section", "Quantify this bullet (asks you for the metric)", "Make ATS-safe variant". Each can be accepted or rejected per hunk.
- A diff view against the parent, the push-to-parent and rebase actions, and revision history with restore.
- Export: PDF, RMD source, and the Typst project as a zip.

### 9.10 Design recreation (A14)

The user uploads their designed resume PDF. A14 gets the PDF pages as images plus the extracted text and writes a Typst template that meets the contract. The loop: compile with the parsed AST, render PNGs (`typst compile --format png`), compute a visual similarity score (SSIM or pixelmatch) against the original, and critique by vision. It iterates up to 6 times. The result goes into the gallery as `kind=recreated` for the user to approve. The gallery ships with 4 hand-built templates.

## 10. Applying

### 10.1 Methods

| ATS / site | Approach | Account | Notes |
|---|---|---|---|
| Greenhouse, Lever, Ashby | **Deterministic adapter** fills the standard fields. An LLM pass handles custom questions. | none | Highest success. Proven first. |
| LinkedIn Easy Apply | Adapter plus the generic agent for multi-step modals | LinkedIn session | Counts toward the LinkedIn mutex and pacing |
| Workday | Adapter for account creation and sign-in, resume-parse correction and multi-step wizard; generic agent fallback | Per-tenant account | Generated password in Keychain; email verification through Gmail |
| SmartRecruiters, Workable, Recruitee, Personio | Generic agent with an adapter hint table | usually none | |
| Naukri, Instahyre, Cutshort | Site adapters plus the generic agent | site session | India logistics facts (CTC, notice period) |
| Unknown / custom forms | **Generic Applicant agent** (A9) | maybe | Falls back to `needs_human` on low confidence |
| Email-to-apply | Gmail send with the resume and letter attached | | Through the gateway like any send |

### 10.2 Pre-flight (before opening the browser)

The package must be approved. The resume and letter compilations must have passed the fit check and lint. The answer set must have no unresolved questions. The posting must still be open (re-fetched). Caps must allow the action. No application may exist for the same idempotency key.

### 10.3 Applicant agent tools (A9)

| Tool | Behaviour |
|---|---|
| `snapshot()` | Returns a compact accessibility snapshot of the page (Playwright ARIA snapshot) with stable element refs such as `e12`, plus visible validation errors. |
| `screenshot()` | Viewport PNG, for vision when the DOM is unhelpful. |
| `fill(ref, value)`, `select(ref, option)`, `check(ref, bool)` | Human-like typing and selection |
| `upload(ref, artifact: "resume"\|"cover_letter"\|...)` | Uploads frozen artifacts only, then verifies that the filename appears. |
| `click(ref)` | Refuses any element classified as a final submit. That requires `submit_application`. |
| `get_fact(key)` / `answer_question(question, field_type, options)` | Answers from facts, then the question bank, then a generated answer that goes through the auditor. Low confidence escalates. |
| `ask_user(question, widget)` | Opens a human task and suspends the run (state is persisted). |
| `read_otp_email({sender_hint, since})` | Polls Gmail for verification codes and links. |
| `submit_application()` | Goes through the gateway (policy, caps, dry-run). Clicks the submit button and captures evidence. |
| `report_submitted(evidence)` / `abort(reason)` | Terminal tools |

Context management: old snapshots are cleared through the API's context editing (`clear_tool_uses_20250919`). Steps are capped at 60 per run, with a per-run cost cap.

**Apply paths** (ADR 004):
- **Deterministic adapters** for Greenhouse, Lever and Ashby fill fields by the ATS field names from the package's question fetch. Custom questions found on the page go through the answer set (facts, then the question bank, then audited drafts, then the candidate).
- A **wizard driver** handles multi-step flows: Workday-like wizards, LinkedIn Easy Apply and job-site questionnaires. It corrects wrong prefilled values (resume-parse mistakes) against the experience facts.
- **Workday accounts** need their own `approval(kind=account)`. The password is generated and stored in Keychain (`headhunter/workday/<tenant>`), and the OTP comes from Gmail. Later applications sign in.
- **The A9 agent** handles unknown forms, whatever an adapter couldn't fill, and validation errors after a submit.
- **Only `submit_application`** (inside a gateway `perform`) ever clicks a final submit. The orchestrator trusts the gateway's record, not the model's claim.
- **Passwords are never answered or asked for.** A password field stops the flow as a sign-in step.

### 10.4 Verifying the application went through (the ladder)

1. **Form level** (immediate): confirmation page detection (URL, heading, thank-you text) plus a screenshot and the final URL. No validation errors remain.
2. **Email** (+5 min to 24 h): Gmail sync matches the ATS confirmation by sender domain (greenhouse, lever, ashbyhq, myworkday and so on), company and title. The application becomes `confirmed`, with the message ID stored.
3. **Portal** (account-based ATS, +24 h): the status page is checked in the browser.
4. **Human** (+48 h with nothing): a `verify` human task, and the item is flagged in the digest.

Retries happen only on proven non-submission. A doubtful case ("maybe submitted") never triggers a blind resubmit. It becomes a human task.

## 11. Outreach

### 11.1 Who

Per application, contacts are ranked: **hiring manager** (team lead or head of function for the role), **recruiter** (talent partner for the region or role), and optionally a **peer** for a referral ask. Quality-first mode contacts at most 2 people per application, and each person at most once in 30 days.

### 11.2 Contact discovery waterfall (free first)

1. The posting itself (Lever and Ashby sometimes name the recruiter; descriptions mention "reporting to…").
2. The LinkedIn job page's "Meet the hiring team" (logged-in browser).
3. LinkedIn people search at the company, filtered by title patterns from the role family (browser, within caps).
4. The company team or leadership pages and engineering blogs (`web_fetch`).
5. **Email**: infer the domain pattern from known addresses (website, GitHub commit emails, press pages). MX check. Note that SMTP probing from a home IP is unreliable (port 25 is often blocked, and catch-all domains exist), so guessed emails are marked `guessed`.
6. **Monid** (only for tier-A applications, within budget): Apollo or ContactOut person match, then Hunter email-finder and verifier. The result is stored with `email_status` and `email_source`. Monid usage: `POST https://api.monid.ai/v1/discover` to find endpoints, `/v1/inspect` to see their schema and price, and `/v1/run` to execute, with `Authorization: Bearer monid_live_…`. Providers and endpoints are pinned in Settings after first discovery. HTTP 402 means the wallet is exhausted, so the system falls back to `guessed` or LinkedIn only. (Verified against docs.monid.ai, 2026-12: sync providers return 200, async ones 202 plus polling of `GET /v1/runs/:runId`. A provider miss is `COMPLETED` with a non-2xx `providerResponse.httpStatus` and is not charged. There is no `BLOCKED` status and no API for workspace budget controls: set the budget in the Monid app; Headhunter enforces `caps.monid` itself.)

### 11.3 Messages (A11, then A8)

- Grounded personalization: one specific hook from the research brief or the contact's public profile, one line of fit evidence (fact-backed), and a low-friction ask. No attachments on the first cold email. A link to a portfolio is allowed. Plain text.
- **LinkedIn invite**: notes are at most 300 characters. **Free LinkedIn accounts get only a small monthly quota of personalized notes.** The setting `linkedin.premium` selects the strategy. Without Premium, the system sends the invite without a note (or with a note only for top targets while quota remains) and sends a DM after the invite is accepted.
- **Email**: the subject line includes the role. Step 1 goes out after the application is submitted (so it can say "I've applied for X"). Follow-ups go at +4 and +10 days. All later steps are cancelled on any reply or on a rejection email. Every email ends with a polite opt-out line, and a "not interested" reply sets `do_not_contact`.
- Variants: A/B variants per step are tracked for reply rates in Analytics. Threads alternate A and B.
- Every draft passes the Truth Auditor (rules plus the LLM) before an approval card exists; meeting asks such as "a 15-minute chat" are not claims. Replies in a thread (matched by Gmail thread id) mark it `replied` and cancel pending steps; a rejection email cancels the application's threads.

### 11.4 LinkedIn channel rules (browser)

The dedicated profile is logged in once by the user (`hh browser:login`). Reads (hiring team, people search, connection state, the owner's own profile for the questionnaire) also go through the gateway for caps and the breaker. Reading the owner's own profile (`ownProfile`) is not held to the `linkedin_read` window, and being signed out there ends that read without tripping the breaker (ADR 007); a successful read records the session as signed in. Each read is its own action, so state is always fresh. Withdrawing stale invites runs on the `linkedin_read` channel: it only shrinks the footprint. Sends are bound to their approved `outreach_message` (entity-bound approvals). The breaker is acknowledged from Mission Control, Telegram `/ack linkedin` or `hh breaker:ack linkedin`. Actions run one at a time under the `linkedin` mutex with jittered pacing (§6.5). **Circuit breaker**: on a checkpoint or authwall URL, a CAPTCHA, an "invitation limit" or "unusual activity" banner, or 3 consecutive failures, the LinkedIn channel pauses for 72 hours. The system notifies the user and does not auto-resume until the user acknowledges. Invites that stay pending for more than 21 days are withdrawn to stay under limits.

## 12. Inbox and tracking

- **Gmail sync** every 5 minutes. Through the Gmail screen (ADR 006, the default) it searches `after:` the last sync time and reads each changed conversation's newest message from its original (`view=att`), without opening it, so nothing is marked read. On the Gmail API backend it uses the History API from the last `historyId`. It processes INBOX and SENT for linked threads, plus messages from known ATS sender domains and contacted people. On the API backend, handled threads get Gmail labels `Headhunter/*`; the screen backend doesn't label.
- **Sending through the Gmail screen**: new mail through the compose window, follow-ups through Reply in the conversation (Gmail threads them). Send is refused unless the screen shows exactly the intended recipients; a message counts as sent only once it is found in Sent, and after Send any doubt is an uncertain outcome that keeps the idempotency key.
- **Triage taxonomy (A12)**: `application_confirmation`, `rejection`, `interview_invite`, `assessment` (take-home or test), `recruiter_inbound`, `reply_positive`, `reply_neutral`, `reply_negative`, `out_of_office`, `referral_offer`, `otp_or_verification`, `job_alert`, `other`.
- **Entity linking**: by thread ID (our sends), sender or contact match, ATS domain plus company plus title, and an LLM disambiguation fallback.
- **Effects**: status transitions (`confirmed`, `rejected`, `interviewing`, `responded`), follow-up cancellation, high-priority Telegram alerts for `interview_invite`, `assessment` and `reply_positive`, and inbound recruiter leads created as postings in a "Leads" lane.

## 13. Dashboard (apps/web)

Local only (bound to `127.0.0.1:3737`), with an optional local passcode. Realtime updates use SSE fed by Postgres NOTIFY.

| Page | Contents |
|---|---|
| **Mission Control** (home) | Today: actions done and planned, cap meters, approvals waiting, alerts, agent and queue status, spend (Claude and Monid), the Supervisor's brief, kill switch |
| **Inbox** | Approvals (applications, outreach, tracks, autopilot proposals), questions from agents, human tasks. Each card supports approve, edit, reject with a reason chip, plus keyboard shortcuts (j/k, a, r, e) and bulk approve for tier A |
| **Pipeline** | Kanban by application state plus a table view. Filters: track, tier, source, region, method |
| **Job detail** | Posting, eligibility, score breakdown, research brief, resume diff and PDF, letter, answers, contacts, outreach timeline, evidence (screenshots, emails), agent run traces |
| **Profile** | The profile questionnaire (full screen until done; ADR 007), then master profile, facts browser (with provenance and verified state), preferences, location policy, logistics, question bank |
| **Tracks** | Role hypotheses and their state, search config, funnel per track, the track master resume |
| **Resume Studio** | §9.9 |
| **Outreach** | People CRM, threads by channel, sequences, reply states, do-not-contact list |
| **Companies** | Registry, ATS status, watchlist priority, blocklist |
| **Analytics** | Funnels by track, source, channel and template, reply rates per message variant, time to response, cost per application, scorer agreement |
| **Runs** | Agent runs with step traces (LLM calls, tool calls, tokens, cost, errors), replay in dry-run |
| **Settings** | Channel modes and caps, quiet hours, location policy, models and effort per agent, budgets, integrations (Anthropic, Gmail, Telegram, Monid, browser session health), sources, schedules, dry-run |

UI stack: Next.js App Router, React Server Components with server actions, Tailwind and shadcn/ui, TanStack Table, dnd-kit (kanban), CodeMirror 6, Recharts, sonner.

## 14. Notifications

- **Telegram bot** (grammY, long polling from the worker). It only responds to `TELEGRAM_CHAT_ID`.
  - Package cards: company, role, score, why, and the resume PDF attached, with buttons **Approve · Reject · Skip company · Open**. Reject offers reason chips.
  - Outreach cards: draft text, with buttons **Approve · Edit (reply with the new text) · Reject**.
  - Human tasks: the question with option buttons or a ForceReply. CAPTCHA and login tasks say "Go to the Mac".
  - Commands: `/status`, `/today`, `/pause`, `/resume`, `/caps`, `/pending`.
  - Dashboard links work on the Mac. Remote access is optional through Tailscale (open question O7).
- **Daily digest** at 08:30 IST, sent by Gmail to the user's own address with a Telegram summary. It covers: yesterday's applications (confirmed or not), new tier-A matches, pending approvals, replies and interviews, upcoming follow-ups, cap and spend usage, issues needing a human, and the Supervisor's plan for today.
- **Dashboard inbox** holds every notification, with read state.

## 15. Data model (Postgres + Drizzle)

All tables have `id` (ULID text), `created_at` and `updated_at`. `jsonb` columns are validated by zod schemas in `packages/core`.

| Table | Purpose / key columns |
|---|---|
| `settings` | `key` PK, `value jsonb` (caps, modes, policies, model config, location policy) |
| `facts` | `kind`, `subject`, `body jsonb`, `source`, `confidence`, `verified`, `supersedes_id` |
| `question_bank` | `question_norm_hash` unique, `question`, `answer jsonb`, `answer_type`, `scope (global/company/ats)`, `source`, `times_used`, `last_used_at` |
| `conversations`, `conversation_messages` | The profile questionnaire (kind `questionnaire`, its state in `state`) and agent chats. `content jsonb` holds raw content blocks, **append-only** |
| `tracks` | `title`, `family`, `seniority`, `status (proposed/active/paused/retired)`, `hypothesis jsonb`, `search jsonb`, `resume_document_id` |
| `companies` | `name`, `domain`, `aliases text[]`, `hq_region`, `size`, `stage`, `ats_type`, `ats_slug`, `careers_url`, `priority`, `blocklisted`, `last_swept_at` |
| `sources` | `type`, `config jsonb`, `enabled`, `cadence`, `health jsonb`, `last_run_at` |
| `job_postings` | `company_id`, `title`, `title_norm`, `locations jsonb`, `workplace`, `remote_scope jsonb`, `eligibility`, `description_md`, `salary jsonb`, `seniority`, `employment_type`, `posted_at`, `apply_url`, `ats_type`, `ats_job_id`, `fingerprint` unique, `status`, `first_seen_at`, `last_seen_at`, `closed_at` |
| `job_sightings` | `posting_id`, `source_id`, `external_id`, `url`, `raw jsonb`, `seen_at`; unique on (`source_id`, `external_id`) |
| `filter_results` | `posting_id`, `passed`, `reasons text[]` |
| `matches` | `posting_id`, `track_id` (unique pair), `score`, `subscores jsonb`, `tier`, `eligibility`, `rationale jsonb`, `scorer_run_id`, `user_verdict`, `verdict_reason` |
| `research_briefs` | `company_id`, `posting_id`, `brief jsonb`, `sources jsonb` |
| `resume_documents` | `kind (master/track/job/letter)`, `parent_id`, `track_id`, `posting_id`, `template_id`, `head_revision_id`, `base_parent_revision_id`, `page_budget`, `locked`, `status` |
| `resume_revisions` | `document_id`, `parent_revision_id`, `content_md`, `ast jsonb`, `author`, `message` (append-only) |
| `resume_templates` | `name`, `kind (gallery/recreated/custom)`, `path`, `ats_safe`, `preview_artifact_id`, `status` |
| `compilations` | `revision_id`, `template_id`, `params jsonb`, `status`, `pages`, `fit_report jsonb`, `lint_report jsonb`, `pdf_artifact_id`, `ms`; unique on (`revision`, `template`, `params_hash`) |
| `artifacts` | `sha256` unique, `kind`, `path`, `bytes`, `mime` |
| `applications` | `posting_id`, `match_id`, `track_id`, `status`, `method`, `resume_compilation_id`, `letter_compilation_id`, `answers jsonb`, `approval_id`, `account_ref`, `submitted_at`, `confirmed_at`, `confirmation jsonb`, `attempts`, `last_error`, `idempotency_key` unique |
| `application_events` | `application_id`, `type`, `data jsonb`, `artifact_ids text[]`, `at` (timeline and evidence) |
| `contacts` | `company_id`, `full_name`, `title`, `role_type`, `linkedin_url` unique, `email`, `email_status`, `email_source`, `location`, `do_not_contact`, `last_contacted_at` |
| `contact_links` | `contact_id`, `application_id`, `relevance`, `reason` |
| `outreach_threads` | `contact_id`, `application_id`, `channel`, `status`, `gmail_thread_id`, `linkedin_thread_url`, `variant` |
| `outreach_messages` | `thread_id`, `step`, `kind`, `subject`, `body`, `status`, `scheduled_for`, `sent_at`, `approval_id`, `external_id`, `idempotency_key` unique |
| `emails` | `gmail_id` unique, `thread_id`, `from`, `to`, `subject`, `snippet`, `received_at`, `labels text[]`, `classification`, `confidence`, `entity_ref jsonb`, `extracted jsonb`, `processed_at` |
| `approvals` | `kind`, `entity_ref jsonb`, `payload jsonb` (a frozen snapshot of what is being approved), `status`, `decided_via`, `decided_at`, `reason`, `edits jsonb` |
| `human_tasks` | `kind`, `prompt`, `widget jsonb`, `context jsonb`, `status`, `blocking_job ref`, `answer jsonb`, `notified_at`, `resolved_at` |
| `action_log` | `action_type`, `channel`, `target_ref jsonb`, `idempotency_key` unique, `status (performed/blocked/failed)`, `blocked_reason`, `dry_run`, `cost_usd`, `evidence_artifact_ids`, `at` (caps are computed from here) |
| `agent_runs` | `agent`, `prompt_version`, `parent_run_id`, `entity_ref`, `status`, `model`, `effort`, `input jsonb`, `output jsonb`, `error`, `tokens_in`, `tokens_out`, `cache_read`, `cache_write`, `cost_usd`, `started_at`, `ended_at` |
| `agent_steps` | `run_id`, `seq`, `type (llm_call/tool_call/tool_result/note)`, `name`, `data jsonb`, `tokens`, `ms` |
| `llm_batches` | `anthropic_batch_id`, `purpose`, `status`, `request_count`, `submitted_at`, `ended_at` (API provider only) |
| `notifications` | `channel`, `kind`, `payload jsonb`, `status`, `external_id`, `sent_at`, `read_at` |
| `credentials_index` | `name`, `keychain_service`, `keychain_account`, `kind`, `status`, `last_verified_at` (metadata only, never secrets) |

## 16. Agent runtime (packages/llm and packages/agents)

### 16.1 Contract

```ts
const tailor = defineAgent({
  name: "tailor",
  prompt: "prompts/tailor.md",            // versioned by content hash -> agent_runs.prompt_version
  model: cfg("agents.tailor.model", "claude-opus-5-5"),
  effort: cfg("agents.tailor.effort", "high"),
  tools: [getFacts, readResume, applyResumePatch, compileAndFit, atsLint, getResearch, submitResult],
  output: TailorResultSchema,             // zod; returned via a strict `submit_result` tool
  limits: { maxIterations: 30, maxCostUsd: 1.5 },
});
const { output, runId, usage, costUsd } = await runAgent(tailor, input, { entityRef, parentRunId, dryRun });
```

### 16.2a Providers (ADR 005)

`settings.llm.provider` chooses where agents run, and `HH_LLM_PROVIDER` overrides it:
- **`claude_code`** (default) runs through the Claude Agent SDK on the owner's claude.ai login, with no API key;
- **`api`** uses the Messages API rules in §16.2.

On Claude Code:
- **Isolation.** Each run is an isolated session: no settings files (so none of the owner's hooks, plugins or CLAUDE.md), our tools only as an in-process MCP server (`mcp__hh__*`), no built-in tools except WebSearch/WebFetch for research agents, `dontAsk` permissions, an empty working directory at `~/.headhunter/claude-code`, and API-key variables stripped.
- **Results.** Agents finish through `submit_result`; `extract()` uses structured output.
- **Suspension.** `ask_user` suspends through the PreToolUse `defer` decision, and the answer resumes the persisted session as the next message. A finished run's transcript is deleted.
- **Usage limits.** A rejection ends the run `rate_limited`, sets `settings.llm_pause` until the reset and notifies the owner. The worker re-sends the job to start after the reset, so nothing is dropped. Mission Control shows the plan's 5-hour and weekly usage.
- **Cost.** A run records $0. Claude Code's list-price estimate is kept in the trace, and `limits.maxCostUsd` caps that estimate as a runaway guard. At most `llm.maxConcurrent` (default 2) Claude Code processes run at once.

### 16.2 Anthropic API usage rules (TS SDK `@anthropic-ai/sdk`, provider `api`)

- **Tool loops**: `client.beta.messages.toolRunner({...})` with `betaZodTool({ name, description, inputSchema: z.object(...), run })` from `@anthropic-ai/sdk/helpers/beta/zod`. Use a manual loop only where the run must **suspend** (`ask_user`) and resume later from persisted state (the Interviewer and Applicant).
- **Structured results**: Claude Opus 5.5 **rejects forced `tool_choice` (`any`/`tool`)**. Agents with tools end by calling a `submit_result` tool with `strict: true`, and the prompt tells them to finish that way. Tool-less extraction uses `client.messages.parse({ ..., output_config: { format: zodOutputFormat(Schema) } })` from `@anthropic-ai/sdk/helpers/zod`, guarding `parsed_output` for null.
- **Thinking and effort**: thinking can't be disabled on Opus 5.5, so don't send `thinking: {type:"disabled"}` or `budget_tokens`. Set `output_config.effort` per agent. No assistant prefill.
- **Refusals**: always check `stop_reason === "refusal"` before reading content. On interactive (non-batch) calls, enable server-side fallbacks by default: `betas: ["server-side-fallback-2026-07-01"]` and `fallbacks: "default"`. These are not allowed on Batches. A batch refusal is retried synchronously.
- **Streaming**: stream any call with large `max_tokens` (for example Tailor or Template Designer) and use `.finalMessage()`.
- **Append-only history**: store `response.content` blocks verbatim, thinking blocks included, and never edit earlier turns (preserved-thinking history checks). Shrink context only with the API's context editing (`context-management-2025-06-27`, `clear_tool_uses_20250919`) or compaction, never by hand-editing transcripts.
- **Server tools**: web research uses `{ type: "web_search_20260209", name: "web_search" }` and `{ type: "web_fetch_20260209", name: "web_fetch" }`. Don't also declare code execution.
- **Batches**: `client.messages.batches.create(...)` for scoring. Results are keyed by `custom_id` (the posting ID plus track ID) and never by position.
- **Errors**: retry 429, 5xx and connection errors with backoff (on top of the SDK's own retries). Never retry 400s. Catch typed SDK errors most-specific first.
- Re-check API shapes against the `claude-api` skill when implementing. Don't code from memory.

### 16.3 Model and effort defaults

| Agent | Model | Effort |
|---|---|---|
| Profile Builder, Strategist, Tailor, Truth Auditor, Supervisor, Template Designer | claude-opus-5-5 | high |
| Interviewer, Company Scout, Researcher, Applicant, Contact Finder, Outreach Writer | claude-opus-5-5 | medium |
| Scorer | claude-sonnet-5-5 | low |
| Inbox Triage | claude-haiku-5-5 | low |

The model is configurable per agent in Settings. The owner chose cheaper models for the bulk agents (O5, decided 2026-12-01, ADR 005) so a subscription's usage limits last: Sonnet for scoring, Haiku for triage. Everything that writes or judges outgoing content stays on Opus.

### 16.4 Prompt caching layout

The render order is tools, then system, then messages. Every agent uses:
1. `tools`: a deterministic order with stable descriptions.
2. `system`: the agent instructions from `prompts/*.md`, frozen with no timestamps. **Breakpoint 1.**
3. A first user block holding the candidate context (profile summary, preferences, style notes, track), which changes rarely. **Breakpoint 2** (1 h TTL for batch runs).
4. The task-specific content (posting, document, page snapshot), uncached.

Watch `usage.cache_read_input_tokens` in `agent_runs`. A zero across repeated runs points to a silent invalidator.

### 16.5 Tracing, cost and budgets

Every LLM call and tool call writes an `agent_steps` row. On the Claude Code provider a run costs $0 (the plan has no per-call charge; Claude Code's list-price estimate is kept in the trace) and the plan's usage limits are the budget (§16.2a). On the API provider, cost is computed from `usage` against a price table in config (claude-opus-5-5: $4/MTok input, $20/MTok output, $0.20/MTok cache reads; web search is billed per search). Budgets are enforced before each call: per run (`limits.maxCostUsd`), per day (the Claude cap), per agent (optional).

**Rough Claude spend at the chosen pace (to validate in Phase 10):** about $0.01–0.03 to score a posting in a batch; $0.3–0.6 per package (research, tailor, audit); $0.1–0.3 for a deterministic-adapter apply and $0.5–1.5 for a generic-agent apply; $0.1–0.3 for outreach. That comes to **about $1–3 per application, or roughly $250–600/month at 5–10 applications a day**, plus scoring and supervision.

### 16.6 Prompts and evals

- Prompts are Markdown files in `packages/agents/prompts/` with a header block (purpose, inputs, output schema name). Their content hash is recorded in each run.
- Golden sets live in `fixtures/evals/{agent}/` and run with `pnpm eval <agent>`. The Scorer is checked against labelled postings (agreement %). Tailor and Auditor are checked against seeded fabrication traps, where the target is 0 unsupported claims shipped. The Applicant is checked against the practice range (§20).

## 17. Browser runtime (packages/browser)

- **Engine**: Playwright `chromium.launchPersistentContext(~/.headhunter/chrome-profile, { channel: "chrome", headless: false })`. It drives real Chrome with a dedicated profile, headed by default (more natural, and the user can step in). One browser instance at a time, shared by all browser tasks through the `browser` queue.
- **Site mutexes and pacing**: `linkedin`, `naukri`, `workday:{tenant}` and others. A pacing model gives log-normal delays between actions, per-character typing delays, scrolls before clicks, mouse moves along curves, and dwell time on pages. Pacing applies only to logged-in sites. Anonymous ATS forms use a light pace.
- **Element refs**: snapshots assign refs to interactive elements (injected `data-hh-ref` attributes). Actions resolve the ref, wait until it is actionable, act, and re-snapshot only the changed regions.
- **Detection**: URL and DOM detectors for checkpoints, CAPTCHAs (reCAPTCHA, hCaptcha, Turnstile iframes), login walls, rate-limit banners and validation errors. These feed circuit breakers (§11.4) and human tasks.
- **Accounts**: per-site credentials are generated (where the user allows account creation) and stored in Keychain (`headhunter/<site>/<tenant>`). Email verification goes through `read_otp_email`.
- **Evidence**: a screenshot after every significant step (on failure, a full-page capture too), plus the final URL and the form values as submitted. All of it goes into `artifacts`.
- **Sessions**: `hh browser:login <site>` opens the profile for manual login and records it in `settings.browser_sessions`. Gmail (`hh browser:login gmail`) signs in through an ordinary Chrome window on the same profile, because Google refuses automated browsers; Gmail then runs in its own tab under the `gmail` mutex beside the `browser` queue, so an application can read its one-time code (ADR 006). A daily `browser` task (`session.check`, 09:15 IST) checks session validity and opens a `login` human task if a session expired. Naukri, Instahyre and Cutshort discovery sources are created only for sites with a valid session; their searches render in that Chrome on the `browser` queue. The worker and the CLI share the one profile through a Postgres advisory lock.

## 18. Integrations and secrets

| Integration | Setup | Notes |
|---|---|---|
| Claude (default provider) | Sign in to Claude Code once (`claude`, then /login). For unattended runs, optionally `claude setup-token` and `hh secret:set CLAUDE_CODE_OAUTH_TOKEN` | Runs on the claude.ai plan (ADR 005). `hh doctor` checks the login and plan; usage limits pause model work until the reset |
| Anthropic API (fallback provider) | `ANTHROPIC_API_KEY` or an `ant auth login` profile; `hh llm:provider api` | The SDK resolves credentials itself |
| Gmail (default: the screen) | `hh browser:login gmail`: sign in to Gmail once in the Headhunter Chrome (worker stopped). `hh gmail:check` checks the screen read-only; `--send-test` emails the owner twice | No credentials. The daily session check verifies it; a signed-out Gmail opens a `login` task (ADR 006) |
| Gmail API (optional) | A Google Cloud project with the Gmail API enabled and an OAuth client of type "Desktop app". `hh gmail:auth` runs the loopback flow and stores the refresh token in Keychain. Scopes: `gmail.modify`, `gmail.send` | Used instead of the screen when configured. **Set the consent screen to "In production"**: "Testing" refresh tokens expire after 7 days |
| Telegram | Create a bot with @BotFather, put the token in Keychain, and `hh telegram:link` captures the chat ID | Long polling, so no public URL is needed |
| Monid | Store the `monid_live_…` API key in Keychain. `hh monid:setup` discovers and pins the email-finder, verifier and person-match endpoints and sets workspace budget controls | Pay per call, within the budget |
| LinkedIn, Naukri, Wellfound | `hh browser:login <site>` | Sessions persist in the Chrome profile |
| Typst | `brew install typst` and `poppler` (for `pdftotext` and `pdftoppm`) | `hh doctor` checks the versions |

**Secrets**: macOS Keychain through `@napi-rs/keyring` under service `headhunter`. An env var of the same name overrides Keychain (useful in tests). `.env.local` holds only non-secret config. Secrets never go in the database, logs or prompts.

## 19. Risks and compliance

| Risk | Mitigation |
|---|---|
| LinkedIn restricts the account (automation is against the User Agreement; the user accepted this risk) | Dedicated profile, conservative caps below known limits, one action at a time, working hours only, circuit breaker with 72 h pause and acknowledgement required, invites withdrawn after 21 days, guest endpoints used for discovery |
| A fabricated or wrong claim reaches an employer | Facts-only tailoring through patch operations, the Truth Auditor, approval by default, question bank with confidence thresholds |
| Duplicate or spammy applications | Fingerprint dedupe, idempotency keys, per-company caps, tier-A-only autopilot |
| Outreach feels like spam or hurts reputation | At most 2 contacts per application, at most 2 follow-ups, personalization checked by the auditor, do-not-contact, opt-out line, sends in recipient business hours |
| Email law (GDPR for EU contacts, CAN-SPAM) | Low-volume one-to-one messages relevant to an application, minimal contact data stored, opt-out honoured at once, delete-contact action |
| ATS anti-bot measures and CAPTCHAs | Human-pace headed browser, human handoff, ATS proven list for autopilot |
| Gmail session expiry or a Gmail screen change | Daily session check and a `login` task; screen changes fail as `Gmail screen:` errors before Send, and any doubt after Send is an uncertain outcome (never a second send); `hh gmail:check` |
| Cost runaway (Claude or Monid) | Per-run, daily and monthly budgets; kill switch; Monid workspace controls |
| Mac asleep or offline | Missed schedules skipped, not burst. Optional `caffeinate` during working hours. The digest reports gaps. |
| Data loss | Nightly `pg_dump` to `~/.headhunter/backups` (keep 14 days) plus an artifact manifest |
| Source endpoints change | Each connector has health checks and recorded fixtures; the Supervisor pauses failing sources and alerts |

## 20. Testing strategy

- **Unit tests** (Vitest): RMD parser and serializer round-trips, the Typst escaping, the fit-report computation, dedupe and fingerprinting, filters, the location policy, state machines, gateway policy decisions, caps windows and the 3-way merge.
- **Contract tests**: each source connector against recorded payloads in `fixtures/postings/`.
- **Practice range**: local mock ATS forms in `fixtures/ats-forms/`, served by a tiny static server. They mimic Greenhouse, Lever and Ashby, a Workday-like multi-step wizard, custom questions, file upload, validation errors, a CAPTCHA placeholder and a confirmation page. The Applicant must reach ≥ 95% success here before touching real forms. Playwright Test runs these end to end.
- **Agent evals**: §16.6.
- **Dry-run end to end**: the full pipeline against real sources with `HH_DRY_RUN=true`. No submits or sends.
- **No real side effects in tests, ever.** Email tests send only to the user's own address. LinkedIn tests are read-only.

## 21. Later (not in v1)

Interview prep packets (company brief, likely questions, STAR stories from facts); calendar integration for interview scheduling; offer comparison; a voice interview mode (local TTS and STT); a Chrome extension for one-click "send to Headhunter" on any posting; multi-user.

## 22. Open questions

Most of these are answered *inside the app* during intake. None block Phases 0 to 3.

| # | Question | Default until answered |
|---|---|---|
| O1 | Would you relocate (with sponsorship) to Europe, UK, the Middle East or SEA for the right role, or only remote? | Remote only |
| O2 | Do you have LinkedIn Premium (notes quota, InMail)? | Assume free; note-less invites plus a DM after acceptance |
| O3 | Compensation floors: Bengaluru (INR CTC) and remote (USD/EUR/GBP/AED)? | Expected CTC asked in the questionnaire; no floor filter until set |
| O4 | Engagement types: full-time only, or also contractor / B2B / EOR for remote roles? | Full-time plus EOR; contractor flagged |
| O5 | Keep Claude Opus 5.5 for every agent, or let the bulk Scorer and Triage use a cheaper model? | **Decided 2026-12-01:** Sonnet for scoring, Haiku for triage, Opus for the rest (ADR 005) |
| O6 | Current employer and other companies to blocklist? | Settings (blocklist constraints) |
| O7 | Remote access to the dashboard from your phone (Tailscale)? | Telegram only |
| O8 | May the system create ATS accounts (Workday and others) on your behalf with generated passwords? | Yes, through approval; never autopilot |
| O9 | Monthly Monid budget? | $25 |
