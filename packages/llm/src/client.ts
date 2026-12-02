import Anthropic from "@anthropic-ai/sdk";
import { keychain, SECRET_NAMES } from "@hh/integrations";
import { assertLiveLlmAllowed } from "./provider";

export type AnthropicFactory = () => Anthropic;

let factory: AnthropicFactory | undefined;
let instance: Anthropic | undefined;

/**
 * Shared Anthropic client. Credentials: ANTHROPIC_API_KEY (env or Keychain), otherwise the SDK's own resolution
 * (ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile). The SDK retries 429/5xx/connection errors with backoff.
 */
export function getAnthropic(): Anthropic {
  if (factory) return factory();
  assertLiveLlmAllowed();
  if (!instance) {
    const apiKey = keychain.get(SECRET_NAMES.anthropicApiKey) ?? undefined;
    instance = new Anthropic({ ...(apiKey ? { apiKey } : {}), maxRetries: 4, timeout: 10 * 60_000 });
  }
  return instance;
}

/** Tests inject a client with a mock fetch. Pass undefined to restore the default. */
export function setAnthropicFactory(f: AnthropicFactory | undefined): void {
  factory = f;
  instance = undefined;
}

export function hasAnthropicCredentials(): boolean {
  return !!(keychain.get(SECRET_NAMES.anthropicApiKey) || process.env.ANTHROPIC_AUTH_TOKEN);
}
