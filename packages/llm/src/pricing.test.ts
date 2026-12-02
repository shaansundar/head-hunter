import { describe, expect, it } from "vitest";
import { usageToCost } from "./pricing";

describe("usageToCost", () => {
  it("prices Opus 5.5 input, output, cache reads and writes", () => {
    expect(usageToCost("claude-opus-5-5", { input_tokens: 1_000_000 })).toBeCloseTo(4);
    expect(usageToCost("claude-opus-5-5", { output_tokens: 1_000_000 })).toBeCloseTo(20);
    expect(usageToCost("claude-opus-5-5", { cache_read_input_tokens: 1_000_000 })).toBeCloseTo(0.2);
    expect(usageToCost("claude-opus-5-5", { cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(5);
    expect(
      usageToCost("claude-opus-5-5", {
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 },
      }),
    ).toBeCloseTo(8);
  });
  it("halves batch costs and adds web searches", () => {
    expect(usageToCost("claude-opus-5-5", { input_tokens: 1_000_000 }, { batch: true })).toBeCloseTo(2);
    expect(
      usageToCost("claude-opus-5-5", { server_tool_use: { web_search_requests: 3, web_fetch_requests: 0 } }),
    ).toBeCloseTo(0.03);
  });
});
