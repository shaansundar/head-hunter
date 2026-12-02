import Anthropic from "@anthropic-ai/sdk";

export class BudgetExceededError extends Error {
  constructor(
    readonly scope: "run" | "day" | "agent",
    message: string,
  ) {
    super(message);
  }
}

/** Retry policy on top of the SDK's own retries: 429, 5xx and connection errors are retryable; 4xx never. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof Anthropic.RateLimitError) return true;
  if (err instanceof Anthropic.InternalServerError) return true;
  if (err instanceof Anthropic.APIConnectionError) return true; // includes timeouts
  if (err instanceof Anthropic.APIError) return typeof err.status === "number" && err.status >= 500;
  return false;
}

export function describeError(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `${err.constructor.name} ${err.status ?? ""}: ${err.message}`.trim();
  return err instanceof Error ? err.message : String(err);
}
