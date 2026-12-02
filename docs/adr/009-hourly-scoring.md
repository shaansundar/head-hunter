# ADR 009: Score new matches every hour, not once a night

- Status: accepted
- Date: 2026-12-02
- Context: SPEC §6.2, §8.6; ADR 005 (Claude Code provider), ADR 008 (track hygiene)

## Context

Scoring ran once a night at 01:30 IST. The nightly slot came from the API design, where Message Batches halve the price and can take hours. On Claude Code (the default since ADR 005) there are no batches, so waiting buys nothing.

On the first real day it cost a day. Tracks were approved at 14:17 IST, LinkedIn searches found 95 eligible jobs that afternoon, and none could be scored before 01:30. Packages, approvals, applications and outreach all wait on scoring, so nothing moved. The slot was also fragile: cron slots missed while the Mac sleeps or the worker is down are skipped, not made up, so a Mac asleep at 01:30 lost the whole day's scoring.

## Decision

1. **Hourly.** `scoring.batch.submit` runs at minute 5 of every hour (`CRONS` in `@hh/core`), on both providers. Matches found by a sweep are scored within the hour, and a tier-A match's package starts building right after.
2. **No overlap.** A run takes only `pending` matches of active tracks and marks them `queued`, so a later run never re-queues a group that is still waiting (for example, deferred to a usage-limit reset).
3. **Nothing stays stuck.** Each run first releases matches that have been `queued` for over 2 hours while nothing is scoring: no `scoring.group` job queued, deferred or running, and no open scoring batch (`releaseStuckScoring`). That covers a worker stopped mid-call past the job's retries.

## Consequences

- Scoring spends the owner's Claude quota during the day, in small Sonnet calls (≤ 10 postings each). A usage limit pauses it until the reset, as before.
- On the API provider, batches are smaller and more frequent. They keep the 50% price.
- Tests: `phase5.int.test.ts` covers a second run skipping queued matches and the stuck-match release, including staying put while another group is queued.
