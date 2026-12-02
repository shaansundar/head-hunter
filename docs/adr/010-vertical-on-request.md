# ADR 010: A new vertical on request

- Status: accepted
- Date: 2026-12-02
- Context: SPEC §5, §7.3, §8.5; ADR 007 (questionnaire), ADR 008 (track hygiene), ADR 009 (hourly scoring)

## Context

Tracks came only from the Career Strategist (A3), which proposes roles from the profile. The owner wanted to add a vertical of their own: type a role in their own words, have the agent think it through and ask clarifying questions, and have it included in new hunts.

When asked, the owner chose:
- **Activation.** Active at once. The review screen is the approval: confirming makes the track active, gives it a master resume and starts the hunt.
- **Questions.** Think, flow, then follow-ups. One planning step prepares every question, so moving between them has no waiting. After the answers, the draft may ask one or two follow-ups, once, before it drafts the track.
- **Overlaps and weak fits.** Tell the owner and let them choose. If an existing track already covers the role, the first question offers to widen it or start a separate track. If the profile barely supports the role, the agent says so plainly, lists the gaps and asks whether to continue.

## Decision

1. **A15 Vertical Planner** (`packages/agents/src/vertical.ts`, prompt `vertical.md`) runs in two modes on the Strategist's context: the profile with fact refs, preferences and the location policy.
   - Tools: `market_stats` plus web search and fetch, capped by the prompt because the owner is waiting.
   - Effort: medium (agent `vertical_planner`), because it is interactive.
   - `plan` returns `VerticalPlan`: what it understood, an overlapping track (by id), the fit (`strong`, `partial` or `weak`, citing facts, with gaps), a market note, 2 to 5 questions and notes.
   - `draft` returns `VerticalDraft`: either follow-ups, a `RoleHypothesis`, or the additions to an existing track's search.
2. **Code asks the two choices that matter.**
   - The overlap question ("Widen X, or start a separate track?") and the weak-fit question ("Hunt for it anyway?") are built in code from the plan's structured fields, so they are always asked when they apply.
   - "No" to a weak fit stops the vertical, and nothing is drafted.
   - If a draft turns out to duplicate an existing track (`sameRole`) and nothing was asked about overlap, the overlap question comes in first. The owner always decides about duplicates.
   - The Strategist's weekly review never recommends retiring an owner-requested track as a duplicate (`origin: "owner"`).
3. **State** is a `conversations` row of kind `vertical` holding a `VerticalState`, changed under a row lock (`@hh/db` repos/vertical).
   - Phases: `thinking` → `asking` → `drafting`, which can loop back to `asking` once for follow-ups → `review` → `saving` → `done`. `stopped` is the exit for a weak fit the owner declined.
   - The dashboard records answers and review edits with no model call.
   - The worker queues are `vertical.plan`, `vertical.draft` and `vertical.finish`.
   - Changing an answer from the review reopens that question and redoes the draft.
4. **The wait screens show real work.** The view reads the planner's current `agent_steps` and describes them: web searches with their query, pages by host, job counts. Fake progress steps are never shown. Claude Code logs these as tool uses in its assistant messages. The API provider now traces `server_tool_use` blocks with their input too.
5. **Confirming starts the hunt** (`finishVertical`, safe to retry).
   - A new track is inserted with the hypothesis plus `origin: "owner"` and the request. `activateTrack` then makes it active and forks its master resume. This is the same code an approved Strategist proposal uses, moved out of the approval handler.
   - Widening merges the additions into the track's search. New titles go first, because LinkedIn searches a track's first three titles, and nothing already excluded is added back.
   - `matchKnownPostings` then matches open postings from the last 30 days that passed the global filters, so the vertical doesn't wait for fresh sweeps.
   - It queues `sources.schedule`, which creates the track's LinkedIn search and sweeps due sources. If anything matched, it also queues `scoring.batch.submit`.
6. **UI.** "New vertical" on Tracks opens `/tracks/new` in the questionnaire's full-screen frame. Screen 1 is the description. Then come a thinking screen, one question per screen (keyboard: letters pick, Enter continues, skip or explain always available), and a review of the drafted track with editable title and search, ending in "Start hunting". Owner-requested tracks carry a "your request" badge on Tracks.

## Consequences

- A role the Strategist would never propose can be hunted within minutes, with the same truth rules:
  - fact refs are checked and unknown ones dropped;
  - place words are removed from exclusions;
  - deal-breakers bind.
- Two model calls per vertical (three with follow-ups), each with up to a few web searches. That is cheaper than a Strategist run, which is about 90k tokens.
- Postings match a track when every word of one of its titles appears in the job title (`relevantToTrack`). The draft prompt asks for plain titles without domain qualifiers for this reason. A qualified title would silently match nothing.
- Overlapping tracks can exist when the owner chooses "separate". Scoring and packaging treat them as any two tracks, so a posting can match both.
