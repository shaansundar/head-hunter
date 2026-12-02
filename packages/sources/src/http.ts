import type { FetchLike } from "./types";

export const USER_AGENT = "headhunter-local/0.1 (personal job search; contact via owner)";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status} for ${url}`);
  }
}

/** fetch with a timeout, a polite user agent, and retries on 429/5xx with backoff (never on 4xx). */
export function politeFetch(opts: { timeoutMs?: number; retries?: number } = {}): FetchLike {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const retries = opts.retries ?? 2;
  return async (url, init = {}) => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json, text/html;q=0.9, */*;q=0.8",
            ...(init.headers ?? {}),
          },
          signal: init.signal ?? AbortSignal.timeout(timeoutMs),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          const retryAfter = Number(res.headers.get("retry-after"));
          await sleep(
            Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1500 * 2 ** attempt,
          );
          continue;
        }
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(1500 * 2 ** attempt);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function getJson<T>(fetchImpl: FetchLike, url: string, init?: RequestInit): Promise<T> {
  const res = await fetchImpl(url, init);
  if (!res.ok) throw new HttpError(res.status, url);
  return (await res.json()) as T;
}

export async function getText(fetchImpl: FetchLike, url: string, init?: RequestInit): Promise<string> {
  const res = await fetchImpl(url, init);
  if (!res.ok) throw new HttpError(res.status, url);
  return res.text();
}

/** Exists-check used by ATS probing: 200 with a body that passes `ok`. */
export async function probeJson(
  fetchImpl: FetchLike,
  url: string,
  ok: (j: unknown) => boolean,
  init?: RequestInit,
): Promise<boolean> {
  try {
    const res = await fetchImpl(url, init);
    if (!res.ok) return false;
    return ok(await res.json());
  } catch {
    return false;
  }
}

/**
 * A FetchLike over the curl CLI. Some job sites (Workday's CXS API) reject Node's TLS fingerprint with 429 but
 * serve curl normally. Same polite user agent, timeout and JSON bodies.
 */
export function curlFetch(opts: { timeoutSec?: number } = {}): FetchLike {
  return async (url, init = {}) => {
    const { execFile } = await import("node:child_process");
    const args = [
      "-s",
      "-m",
      String(opts.timeoutSec ?? 30),
      "-A",
      USER_AGENT,
      "-X",
      init.method ?? "GET",
      "-w",
      "\n__HH_STATUS__%{http_code}",
    ];
    const headers = new Headers(init.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    headers.forEach((v, k) => {
      args.push("-H", `${k}: ${v}`);
    });
    if (init.body) args.push("--data-binary", String(init.body));
    args.push(url);
    const out = await new Promise<string>((resolve, reject) =>
      execFile("curl", args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
    const idx = out.lastIndexOf("\n__HH_STATUS__");
    const status = Number(out.slice(idx + "\n__HH_STATUS__".length)) || 599;
    return new Response(out.slice(0, idx), { status: status === 0 ? 599 : status });
  };
}
