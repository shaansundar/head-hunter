# ADR 005: Agents run on Claude Code by default; the API is a fallback

- Status: accepted
- Date: 2026-12-01
- Context: SPEC §16, §18; invariants 1 and 5

## Context

The owner asked to stop paying for the Anthropic API with a key and to run the agents through their local Claude Code on their claude.ai (Pro) subscription. Every agent and package was built on the Messages API through `@anthropic-ai/sdk`:
- tool runner and manual suspend loops;
- structured outputs and Message Batches;
- server-side web tools;
- refusal fallbacks.

A subscription changes the constraints. There is no per-call charge, but there are 5-hour and weekly usage limits that the owner's own Claude use shares, and no Message Batches.

## Decision

1. **Provider switch.** `settings.llm.provider` takes `claude_code` (the default) or `api`, and `HH_LLM_PROVIDER` overrides it. `runAgent`, `extract`, `startSuspendable` and `resumeSuspendable` dispatch on the provider. A suspended run resumes on the provider that started it. The API path is unchanged and still covered by the MockAnthropic tests.
2. **Claude Code through the Agent SDK** (`@anthropic-ai/claude-agent-sdk`, which bundles a version-matched Claude Code). Each run is one session, isolated from the owner's own Claude Code:
   - `settingSources: []`, so none of the owner's settings, hooks, plugins or CLAUDE.md load;
   - `strictMcpConfig`, no built-in tools except WebSearch/WebFetch for the research agents, and `dontAsk` permissions;
   - an empty working directory at `~/.headhunter/claude-code`;
   - API-key variables are removed from the subprocess environment, so it always uses the claude.ai login, or a `claude setup-token` token from Keychain (`CLAUDE_CODE_OAUTH_TOKEN`);
   - session transcripts are not persisted, except for runs that suspend. Those transcripts are deleted when the run finishes.
3. **Tools** run in-process as an SDK MCP server (`mcp__hh__<name>`), traced by the same `runTraced`. Tool aliases map the bare names that prompts use. Agents still finish through `submit_result`, validated with zod. `extract()` uses Claude Code's structured output (`outputFormat`).
4. **Suspension** (`ask_user`) uses the PreToolUse `defer` decision. The turn ends with `deferred_tool_use`, the human task opens, and the session persists. On resume, the in-process MCP server cannot re-run the deferred call in a new process, so it is dropped (`CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL=1`) and the answer arrives as the next user message. A suspending tool called alongside other tools is refused and asked to be called alone, because `defer` needs a single call.
5. **Usage limits are a pause, not a failure.** A `rate_limit_event` with status `rejected` does four things:
   - ends the run `rate_limited`;
   - records `settings.llm_pause` until the reset;
   - notifies the owner once;
   - throws `UsageLimitError`.

   The worker sends the same job again with `startAfter` one minute past the reset, and the current job completes. New runs check the pause first and start no process. The plan's usage windows are kept in `settings.claude_usage` for Mission Control and `hh doctor`.
6. **Cheaper models for bulk work** (the owner's choice): the Scorer runs on `claude-sonnet-5-5` and Inbox Triage on `claude-haiku-5-5`. Everything that writes or judges outgoing content stays on Opus 5.5.
7. **Scoring without batches.** On Claude Code, nightly scoring groups pending matches by track, up to 10 per call. Each group is a `scoring.group` job whose structured result is keyed by posting id; a posting left out goes back to `pending`. On the API provider, Message Batches stay. (ADR 009 moved scoring from nightly to hourly.)
8. **Cost.** A Claude Code run records $0 (a subscription has no per-call charge) and keeps Claude Code's list-price estimate in the trace (`notionalUsd`). The per-run `limits.maxCostUsd` becomes the session's `maxBudgetUsd`, a runaway guard measured on that estimate. Claude Code processes are capped by `settings.llm.maxConcurrent` (default 2).
9. **Supply chain.** The SDK is pinned to a release older than pnpm's minimum release age (0.3.332). No `minimumReleaseAgeExclude` entries are added.

## Consequences

- No API key is needed. `hh doctor` checks the Claude Code login and plan without a model call, and `hh llm:status --live` makes one tiny Haiku call. `hh llm:provider` switches providers, and `hh llm:resume` clears a pause early.
- Heavy days stop at the plan's limit and continue after the reset. Throughput is bounded by the plan, not by money.
- Refusal fallbacks, retries, context management and prompt caching are Claude Code's own, so the API-only request extras (fallback betas, context editing, `cache_control`) do not apply on this provider.
- Tests use `FakeClaudeCode` (`@hh/llm/testing/fake-claude-code`). It connects a real MCP client to our in-process server, runs the hooks, and emulates defer, resume, structured output, refusals and usage limits. Existing tests pin `HH_LLM_PROVIDER=api`.
- The Agent SDK's terms of use apply. This is personal use by the subscriber on their own Mac.
