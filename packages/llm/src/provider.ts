import { env, type LlmProvider } from "@hh/core";
import { getSetting } from "@hh/db";
import { hasAnthropicCredentials } from "./client";

/**
 * Which backend runs agents (ADR 005). `HH_LLM_PROVIDER` wins (tests pin `api`), then Settings → llm.provider,
 * defaulting to `claude_code`: the local Claude Code on the owner's claude.ai login, no API key needed.
 */
export async function llmProvider(): Promise<LlmProvider> {
  const over = (globalThis as { __hhLlmProvider?: LlmProvider }).__hhLlmProvider;
  if (over) return over;
  const forced = env().HH_LLM_PROVIDER;
  if (forced) return forced;
  try {
    return (await getSetting("llm")).provider;
  } catch {
    return "claude_code";
  }
}

/**
 * Whether model work can run at all. The API provider needs a key; Claude Code needs its login, which is checked
 * by `hh doctor` (an expired login surfaces as a failed run with a clear message rather than a silent skip).
 */
export async function llmAvailable(): Promise<boolean> {
  return (await llmProvider()) === "api" ? hasAnthropicCredentials() : true;
}

/** Tests switch provider without touching the cached env. Pass undefined to restore. */
export function setLlmProviderOverride(p: LlmProvider | undefined): void {
  (globalThis as { __hhLlmProvider?: LlmProvider }).__hhLlmProvider = p;
}

/**
 * Real model calls never run against a test database (`*_test`) by accident: tests script the model (MockAnthropic,
 * FakeClaudeCode). Evals that deliberately use the test database set HH_ALLOW_LIVE_LLM=1.
 */
export function assertLiveLlmAllowed(): void {
  if (env().DATABASE_URL.endsWith("_test") && process.env.HH_ALLOW_LIVE_LLM !== "1") {
    throw new Error(
      "Refusing a real model call against a test database: script the model (MockAnthropic / FakeClaudeCode), or set HH_ALLOW_LIVE_LLM=1 for an eval.",
    );
  }
}
