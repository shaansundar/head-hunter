import { keychain, SECRET_NAMES } from "./keychain";

/**
 * Monid (https://docs.monid.ai): discover, inspect and run third-party data endpoints, pay per call.
 * The live API is ahead of its docs: prices come as `amount: { value, currency }` (the docs show a plain number) and
 * inspect describes inputs per request part (`input.queryParams` / `input.body` / `input.pathParams`, sent the same
 * way in `run`) instead of one flat `inputSchema`. Both shapes are handled.
 */
type Money = number | { value: number; currency?: string };
export interface MonidPrice {
  /** PER_CALL, PER_RESULT, TIERED, PER_UNIT_MATRIX… */
  type: string;
  amount: Money;
  flatFee?: Money | null;
  currency?: string;
  notes?: string[] | null;
}
export interface MonidEndpoint {
  provider: string;
  providerName?: string;
  endpoint: string;
  description?: string;
  price: MonidPrice;
}
export type MonidParamPart = "queryParams" | "body" | "pathParams";
export interface MonidInspect extends MonidEndpoint {
  id?: string;
  summary?: string | null;
  method?: string;
  /** Older API: one JSON schema for a flat input. */
  inputSchema?: Record<string, unknown> | null;
  /** Live API: one JSON schema per request part. */
  input?: Partial<Record<MonidParamPart | "bodyType", Record<string, unknown>>> | null;
  docUrl?: string | null;
}

const money = (m: Money | null | undefined): number | null => {
  const v = typeof m === "number" ? m : m?.value;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** The USD price of one call (amount plus any flat fee), or null when Monid doesn't give one. */
export function priceUsd(p: MonidPrice | null | undefined): number | null {
  const amount = money(p?.amount);
  return amount === null ? null : amount + (money(p?.flatFee) ?? 0);
}

/** Where each input parameter goes, from an inspect response; null when the endpoint takes a flat input. */
export function monidParamParts(d: MonidInspect): Record<string, MonidParamPart> | null {
  if (!d.input) return null;
  const out: Record<string, MonidParamPart> = {};
  for (const part of ["pathParams", "queryParams", "body"] as const) {
    const props = (d.input[part] as { properties?: Record<string, unknown> } | undefined)?.properties;
    for (const k of Object.keys(props ?? {})) out[k] ??= part;
  }
  return Object.keys(out).length ? out : null;
}

/** A run's `input`: split into request parts when the endpoint has them (unknown or empty parameters dropped). */
export function monidInput(
  params: Record<string, unknown>,
  parts: Record<string, MonidParamPart> | null | undefined,
): Record<string, unknown> {
  if (!parts) return params;
  const input: Partial<Record<MonidParamPart, Record<string, unknown>>> = {};
  for (const [k, v] of Object.entries(params)) {
    const part = parts[k];
    if (!part || v === undefined || v === null || v === "") continue;
    (input[part] ??= {})[k] = v;
  }
  return input;
}
export interface MonidRun {
  runId: string;
  provider: string;
  endpoint: string;
  status: "READY" | "RUNNING" | "COMPLETED" | "FAILED";
  output?: unknown;
  providerResponse?: { httpStatus?: number; error?: { status?: number; message?: string } } | null;
  price?: MonidPrice;
  /** `{ value, currency }` in USD (runs/{id}); tolerated as `{ amount: { value } }` too. */
  cost?: { value?: number; amount?: Money; currency?: string } | null;
  billing?: { reportedCost?: { value: number; unit: string } } | null;
  resultCount?: number | null;
}

export class MonidError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly requestId?: string | null,
  ) {
    super(`Monid ${code}: ${message}`);
  }
  /** Wallet empty (402): fall back to free routes. */
  get paymentRequired() {
    return this.code === 402;
  }
}

/** USD actually charged for a run (provider errors are free). */
export function monidCost(r: MonidRun): number {
  const c = r.cost ? (typeof r.cost.value === "number" ? r.cost.value : money(r.cost.amount)) : null;
  if (c !== null) return c;
  const rep = r.billing?.reportedCost;
  if (rep && typeof rep.value === "number") return rep.unit === "MICRO_DOLLAR" ? rep.value / 1e6 : rep.value;
  return 0;
}

/** Did the provider return data? (COMPLETED + 2xx) */
export function monidOk(r: MonidRun): boolean {
  return (
    r.status === "COMPLETED" &&
    (r.providerResponse?.httpStatus ?? 200) < 400 &&
    r.output !== null &&
    r.output !== undefined
  );
}

export interface MonidClient {
  discover(query: string, limit?: number): Promise<MonidEndpoint[]>;
  inspect(provider: string, endpoint: string): Promise<MonidInspect>;
  /** Runs and waits for a terminal status (polls async providers). */
  run(
    provider: string,
    endpoint: string,
    input: Record<string, unknown>,
    opts?: { timeoutMs?: number; pollMs?: number },
  ): Promise<MonidRun>;
  balance(): Promise<number>;
}

export function monidConfigured(): boolean {
  return !!keychain.get(SECRET_NAMES.monidApiKey);
}

export function createMonid(opts: { apiKey?: string; fetch?: typeof fetch; baseUrl?: string } = {}): MonidClient {
  const key = opts.apiKey ?? keychain.get(SECRET_NAMES.monidApiKey);
  if (!key) throw new Error("Monid is not configured: pnpm hh secret:set MONID_API_KEY");
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://api.monid.ai";
  const call = async <T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> => {
    const res = await f(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as T & { message?: string }) : ({} as T & { message?: string });
    if (!res.ok)
      throw new MonidError(
        res.status,
        (data as { message?: string }).message ?? res.statusText,
        res.headers.get("x-request-id"),
      );
    return { status: res.status, data };
  };
  return {
    async discover(query, limit = 5) {
      return (await call<{ results: MonidEndpoint[] }>("POST", "/v1/discover", { query, limit })).data.results ?? [];
    },
    async inspect(provider, endpoint) {
      return (await call<MonidInspect>("POST", "/v1/inspect", { provider, endpoint })).data;
    },
    async run(provider, endpoint, input, o = {}) {
      let r = (await call<MonidRun>("POST", "/v1/run", { provider, endpoint, input })).data;
      const deadline = Date.now() + (o.timeoutMs ?? 120_000);
      while (r.status === "READY" || r.status === "RUNNING") {
        if (Date.now() > deadline) throw new MonidError(408, `run ${r.runId} still ${r.status}`);
        await new Promise((res) => setTimeout(res, o.pollMs ?? 3000));
        r = (await call<MonidRun>("GET", `/v1/runs/${r.runId}`)).data;
      }
      return r;
    },
    async balance() {
      return (await call<{ balance: { value: number } }>("GET", "/v1/wallet/balance")).data.balance.value;
    },
  };
}
