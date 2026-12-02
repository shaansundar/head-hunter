import { describe, expect, it } from "vitest";
import { createMonid, MonidError, monidCost, monidInput, monidOk, monidParamParts, priceUsd } from "./monid";

/** Responses as documented at docs.monid.ai (API reference: discover, inspect, run, runs, wallet). */
function fakeMonid(script: Record<string, (body: unknown, n: number) => { status: number; body: unknown }>) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const f = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${new URL(url).pathname.replace(/\/v1\/runs\/.+/, "/v1/runs/:id")}`;
    calls.push(`${key} ${init?.headers ? (init.headers as Record<string, string>).Authorization : ""}`);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const r = script[key]!(init?.body ? JSON.parse(String(init.body)) : null, n);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "x-request-id": "req_1" } });
  }) as typeof fetch;
  return { f, calls };
}

describe("Monid client", () => {
  it("discovers, inspects, runs a sync provider, and reads the wallet", async () => {
    const { f, calls } = fakeMonid({
      "POST /v1/discover": (b) => ({
        status: 200,
        body: {
          results: [
            {
              provider: "hunter",
              providerName: "Hunter",
              endpoint: "/email-finder",
              description: "Find an email",
              price: { type: "PER_CALL", amount: 0.01, currency: "USD" },
            },
          ],
          query: (b as { query: string }).query,
          count: 1,
        },
      }),
      "POST /v1/inspect": () => ({
        status: 200,
        body: {
          id: "hunter:/email-finder",
          provider: "hunter",
          endpoint: "/email-finder",
          inputSchema: { type: "object", properties: { domain: { type: "string" } } },
          price: { type: "PER_CALL", amount: 0.01, currency: "USD" },
        },
      }),
      "POST /v1/run": () => ({
        status: 200,
        body: {
          runId: "01H",
          provider: "hunter",
          endpoint: "/email-finder",
          status: "COMPLETED",
          output: { email: "priya@acme.com", score: 94 },
          providerResponse: { httpStatus: 200 },
          billing: { reportedCost: { value: 10000, unit: "MICRO_DOLLAR", currency: "USD" } },
        },
      }),
      "GET /v1/wallet/balance": () => ({ status: 200, body: { balance: { value: 2.85, currency: "USD" } } }),
    });
    const m = createMonid({ apiKey: "monid_live_test", fetch: f });
    expect((await m.discover("email finder"))[0]!.provider).toBe("hunter");
    expect((await m.inspect("hunter", "/email-finder")).inputSchema).toBeTruthy();
    const r = await m.run("hunter", "/email-finder", { domain: "acme.com", full_name: "Priya Raman" });
    expect(monidOk(r)).toBe(true);
    expect(monidCost(r)).toBeCloseTo(0.01);
    expect(await m.balance()).toBe(2.85);
    expect(calls.every((c) => c.endsWith("Bearer monid_live_test"))).toBe(true);
  });

  it("polls async runs to completion; provider errors are COMPLETED, not ok, and free", async () => {
    const { f } = fakeMonid({
      "POST /v1/run": () => ({
        status: 202,
        body: { runId: "01A", provider: "apify", endpoint: "/x", status: "RUNNING" },
      }),
      "GET /v1/runs/:id": (_b, n) => ({
        status: 200,
        body:
          n < 2
            ? { runId: "01A", status: "RUNNING" }
            : {
                runId: "01A",
                status: "COMPLETED",
                output: null,
                providerResponse: { httpStatus: 404, error: { message: "No match found" } },
                cost: { value: 0, currency: "USD" },
              },
      }),
    });
    const r = await createMonid({ apiKey: "k", fetch: f }).run("apify", "/x", {}, { pollMs: 1 });
    expect(r.status).toBe("COMPLETED");
    expect(monidOk(r)).toBe(false);
    expect(monidCost(r)).toBe(0);
  });

  it("raises 402 as paymentRequired", async () => {
    const { f } = fakeMonid({
      "POST /v1/run": () => ({ status: 402, body: { code: 402, message: "Insufficient wallet balance" } }),
    });
    const err = await createMonid({ apiKey: "k", fetch: f })
      .run("hunter", "/email-finder", {})
      .catch((e) => e);
    expect(err).toBeInstanceOf(MonidError);
    expect(err.paymentRequired).toBe(true);
    expect(err.requestId).toBe("req_1");
  });

  it("reads the live API's shapes: prices as { value }, inputs per request part, and builds a run input to match", async () => {
    // Recorded 2026-12-01 from api.monid.ai (inspect hunterio:/email-finder, trimmed).
    const inspect = {
      provider: "hunterio",
      providerName: "Hunter",
      endpoint: "/email-finder",
      method: "GET",
      input: {
        queryParams: {
          type: "object",
          properties: {
            domain: { type: "string" },
            company: { type: "string" },
            first_name: { type: "string" },
            last_name: { type: "string" },
            full_name: { type: "string" },
          },
        },
      },
      price: {
        type: "PER_RESULT",
        amount: { value: 0.0245, currency: "USD" },
        notes: ["Charged only when an address is found."],
      },
    };
    const sent: unknown[] = [];
    const { f } = fakeMonid({
      "POST /v1/discover": () => ({ status: 200, body: { results: [{ ...inspect, input: undefined }], count: 1 } }),
      "POST /v1/inspect": () => ({ status: 200, body: inspect }),
      "POST /v1/run": (b) => {
        sent.push(b);
        return {
          status: 200,
          body: {
            runId: "01L",
            provider: "hunterio",
            endpoint: "/email-finder",
            status: "COMPLETED",
            output: { data: { email: "priya@acme.com" } },
            providerResponse: { httpStatus: 200 },
            price: inspect.price,
            cost: { amount: { value: 0.0245, currency: "USD" } },
          },
        };
      },
    });
    const m = createMonid({ apiKey: "monid_live_test", fetch: f });
    expect(priceUsd((await m.discover("email finder"))[0]!.price)).toBe(0.0245);
    const d = await m.inspect("hunterio", "/email-finder");
    const parts = monidParamParts(d);
    expect(parts).toMatchObject({ domain: "queryParams", first_name: "queryParams", full_name: "queryParams" });
    const input = monidInput(
      { domain: "acme.com", full_name: "Priya Raman", first_name: "priya", nickname: "x", last_name: "" },
      parts,
    );
    expect(input).toEqual({ queryParams: { domain: "acme.com", full_name: "Priya Raman", first_name: "priya" } });
    const r = await m.run("hunterio", "/email-finder", input);
    expect(sent[0]).toEqual({ provider: "hunterio", endpoint: "/email-finder", input });
    expect(monidCost(r)).toBeCloseTo(0.0245);

    // Older shapes still work: plain-number prices with a flat fee, flat inputs, cost as { value }.
    expect(priceUsd({ type: "PER_RESULT", amount: 0.001, flatFee: 0.002, currency: "USD" })).toBeCloseTo(0.003);
    expect(priceUsd({ type: "TIERED", amount: { value: Number.NaN } as never })).toBeNull();
    expect(monidParamParts({ provider: "p", endpoint: "/e", price: inspect.price, inputSchema: {} })).toBeNull();
    expect(monidInput({ domain: "acme.com" }, null)).toEqual({ domain: "acme.com" });
    expect(monidCost({ runId: "x", provider: "p", endpoint: "/e", status: "COMPLETED", cost: { value: 0.003 } })).toBe(
      0.003,
    );
  });
});
