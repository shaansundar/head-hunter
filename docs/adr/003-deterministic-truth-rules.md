# ADR 003: Deterministic truth rules run before the LLM Truth Auditor

- Status: accepted
- Date: 2026-11-30
- Context: SPEC §9.8 (tailoring and truth audit), invariant 2 (truthfulness), §16.6 (fabrication-trap evals)

## Context

The Truth Auditor (A8) is an LLM that checks every claim in a package against the facts. The fabrication-trap eval has a hard target of zero unsupported claims shipped. An LLM-only audit is good at judging paraphrase and implied scope, but it can miss a mechanical violation: a number changed from 38% to 40%, a posting keyword slipped into a bullet, or a skill added to the Skills section.

## Decision

Truthfulness is enforced in three layers. Each layer is cheaper and stricter than the next.

1. **Patch engine** (`packages/resume/src/rmd/patch.ts`).
   - The Tailor edits only through typed patch ops, by node ID.
   - Every text-writing op must cite fact refs that exist.
   - Skills can be reordered or dropped, never added.
   - Locked nodes are untouchable.
   - Invalid ops are rejected with a reason the agent can act on.
2. **Rule audit** (`packages/agents/src/audit-rules.ts`). For every node the Tailor changed relative to the track master, and for every letter paragraph and drafted answer, it flags `high` issues for:
   - missing or unknown fact refs;
   - any number not present in the cited facts (normalized: 2M = 2,000,000; 38% = 38);
   - any posting keyword or must-have gap mentioned without support in the cited facts or a skill fact;
   - skills not on the base resume;
   - changed entry titles or dates.
3. **LLM audit** (A8) judges what rules can't: paraphrase, implied leadership or ownership, and scope.

Both audit layers' claims merge into one `AuditReport`. Any `high` issue sends the work back to the Tailor (at most `packaging.maxAuditLoops`, default 2). After that the package becomes `needs_human` and nothing is published. If the LLM audit cannot run, the package fails closed.

## Consequences

- A whole class of fabrication (tempting keywords, inflated metrics, added skills) is blocked deterministically and is testable without an API key (`audit-rules.test.ts`, `phase7.int.test.ts`).
- Rules can over-flag; for example, a keyword that appears in a fact the Tailor didn't cite. The fix is to cite the right fact, which the feedback tells the Tailor. A human can still edit and approve.
- Only changed nodes are rule-audited. Content the user curated in the master or track master is trusted.
