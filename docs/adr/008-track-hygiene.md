# ADR 008: One Strategist run at a time, and no duplicate tracks

- Status: accepted
- Date: 2026-12-02
- Context: SPEC §7.3, §8.2, §8.6; ADR 005 (Claude Code provider), ADR 007 (questionnaire)

## Context

On the first real day, "Propose tracks" was pressed four times in 20 minutes: once from the questionnaire's last screen and three times from Tracks, which showed no sign that the Strategist was already working (a run takes 2 to 3 minutes). Each press started a full initial run of about 90k tokens. Two runs overlapped and couldn't see each other's tracks, and every proposal was approved, so 6 roles became 14 active tracks.

That had knock-on effects:
- 14 LinkedIn guest searches ran within 45 seconds, and 5 got HTTP 429.
- Each posting would have been scored once per copy of its role that night.
- Retiring a copy didn't help. A retired track's LinkedIn search kept running and its pending matches would still be scored, because neither looked at the track's status.

Two smaller problems surfaced too. The prompt asked for "onsite-only signals" as exclusion keywords, so tracks excluded "onsite", which drops Bengaluru onsite roles the location policy allows. And the owner's `target_roles` and `deal_breakers` preferences weren't treated as binding.

## Decision

1. **One run at a time.** `requestTrackProposals` (`@hh/db`) refuses while a Strategist job is queued or running, or a run started in the last 30 minutes is still marked running. Older ones are treated as cut short. The API answers 409; Tracks shows a "working" banner and disables the button. The weekly cron skips while the Strategist is working.
2. **Initial once, then reviews.** With no tracks, a request asks for an initial set. Once tracks exist, it asks for a review: keep, tune or retire each track (retiring duplicates), and add a role only if no track covers it. The button says "Review tracks".
3. **Duplicates are dropped in code.** `proposeTracks` skips a proposal when `sameRole` matches it against an existing proposed, active or paused track, or an earlier proposal in the same run. `sameRole` compares the role names in the titles: the part before a bracket, spaced dash or comma, split on "/". Seniority words and the domain words every track shares ("web3", "crypto", "ai") are ignored. Two titles match when one name is at least 75% contained in another. Tests use the real titles from that day, plus near-misses that must stay separate ("AI Product Engineer" vs "Product Manager", "Frontend" vs "Full-stack").
4. **Location stays with the location policy.** `cleanExclusions` removes place and work-mode words (onsite, in-office, hybrid, relocation, in-person) from proposed and tuned searches. The prompt says exclusions are for title words only.
5. **Preferences bind.** The prompt requires covering each `target_roles` entry the facts support (naming the ones left out) and never proposing a role that hits a `deal_breakers` entry.
6. **Inactive tracks stop costing.** `syncSources` turns a track's own sources off when it isn't active and back on when it is, unless the source paused itself after failures. Scoring takes only pending matches of active tracks, and a posting is settled once every active track's match is scored.
7. **LinkedIn searches are spaced.** `sources.schedule` queues guest searches 2 minutes apart (`startAfter`). It skips any source whose sweep is still waiting or running, because a singleton key alone doesn't stop duplicate jobs on a standard pg-boss queue.

## Consequences

- One click is one run. A second click can't spend another 90k tokens or race the first.
- Near-duplicate titles can't come back through a weekly review. A false positive (a genuinely new role whose name is contained in an existing track's) is skipped, and the run's result lists it. The owner can ask again after retiring the old track.
- Retiring a track now takes effect within 15 minutes, at the next schedule, for its searches, and immediately for scoring.
