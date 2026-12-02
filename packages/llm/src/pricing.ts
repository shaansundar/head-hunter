/** USD per million tokens. Batch is 50% of standard. Cache writes: 5 min = 1.25x input, 1 h = 2x input. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
}

export const PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
};

export const WEB_SEARCH_USD_PER_REQUEST = 0.01;

export interface UsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
  server_tool_use?: { web_search_requests?: number | null; web_fetch_requests?: number | null } | null;
}

export function priceFor(model: string): ModelPrice {
  return PRICES[model] ?? PRICES["claude-opus-5-5"]!;
}

export function usageToCost(model: string, u: UsageLike, opts: { batch?: boolean } = {}): number {
  const p = priceFor(model);
  const m = 1_000_000;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m =
    u.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens ?? 0) - write1h);
  let cost =
    ((u.input_tokens ?? 0) * p.input +
      (u.output_tokens ?? 0) * p.output +
      (u.cache_read_input_tokens ?? 0) * p.cacheRead +
      write5m * p.input * 1.25 +
      write1h * p.input * 2) /
    m;
  if (opts.batch) cost *= 0.5;
  cost += (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD_PER_REQUEST;
  return cost;
}

export interface UsageTotals {
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export function emptyTotals(): UsageTotals {
  return { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
}

export function addUsage(t: UsageTotals, model: string, u: UsageLike, opts: { batch?: boolean } = {}): number {
  const cost = usageToCost(model, u, opts);
  t.tokensIn += u.input_tokens ?? 0;
  t.tokensOut += u.output_tokens ?? 0;
  t.cacheRead += u.cache_read_input_tokens ?? 0;
  t.cacheWrite += u.cache_creation_input_tokens ?? 0;
  t.costUsd += cost;
  return cost;
}
