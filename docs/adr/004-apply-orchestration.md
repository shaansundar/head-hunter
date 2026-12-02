# ADR 004: Apply orchestration (adapter → wizard → agent, one gated submit)

- Status: accepted
- Date: 2026-12-01
- Context: SPEC §10, §17; invariants 1, 3 and 5

## Context

Approved packages must be submitted reliably across very different forms:
- single-page ATS forms with stable field names (Greenhouse, Lever, Ashby);
- multi-step wizards with accounts and resume parsing (Workday);
- modal flows on logged-in sites (LinkedIn Easy Apply);
- arbitrary custom pages.

At the same time, a final submit must never happen outside the ActionGateway (policy, approval, caps, idempotency, dry-run). A retry must never double-submit.

## Decision

1. **Paths, cheapest and most predictable first.**
   - Deterministic adapters key on the ATS field names that the package's question fetch already has.
   - A generic wizard driver (`driveWizard`) handles multi-step flows, with a facts-based resolver.
   - The A9 Applicant agent takes over only for unknown forms, leftovers and validation errors. It uses the same page, in the same session.
2. **One submit path.**
   - `PageActions.click` refuses elements classified as a final submit.
   - Only `clickFinalSubmit`, called inside the gateway's `perform` (`submitViaGateway`), presses one. In dry-run, `simulate` captures the filled form instead.
   - The orchestrator maps outcomes from the gateway's result, never from the agent's own report.
3. **Outcomes after the click.**
   - A confirmation (URL, heading or text) means `submitted`, and the verification ladder is scheduled.
   - Visible validation errors mean a definite failure: the idempotency key is freed and the agent may fix the fields and resubmit.
   - Anything else raises `UncertainOutcomeError`: the key stays held and a human must check. There is never a blind resubmit.
4. **Status semantics.**
   - Dry runs leave the application `approved`, with a `dry_run` event and its evidence.
   - Live runs move `approved → queued → in_progress`. A gateway deferral (caps or quiet hours) returns the application to `queued` and re-enqueues it at `retryAt`.
5. **Sensitive inputs.**
   - Passwords are never answered by the resolver, asked of the candidate, or drafted.
   - Account creation is its own approved, gated action (`account.create`, never autopilot), with credentials in Keychain.

## Consequences

- **Testing.** The practice range exercises every path with real Chrome and real uploads, both dry (zero submits) and live (against local mock forms). The agent is tested through a conversation-aware scripted model.
- **The wizard resolver's reach.** It is deliberately conservative. Unknown required fields become drafted answers (audited) or questions to the candidate, never guesses.
- **Real logged-in sites** (LinkedIn, Naukri, Instahyre, Cutshort) use the same mechanics, but their markup can only be verified with the owner's sessions.
