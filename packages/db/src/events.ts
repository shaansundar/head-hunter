import { env } from "@hh/core";
import pg from "pg";
import { getPool } from "./client";

export const EVENTS_CHANNEL = "hh_events";

export interface HhEvent {
  type: string;
  [k: string]: unknown;
}

/** Publishes an event to the dashboard SSE stream (Postgres NOTIFY). Payloads are kept small. */
export async function publish(event: HhEvent): Promise<void> {
  let body = JSON.stringify({ ...event, at: new Date().toISOString() });
  if (body.length > 7000) body = JSON.stringify({ type: event.type, truncated: true, at: new Date().toISOString() });
  await getPool().query("select pg_notify($1, $2)", [EVENTS_CHANNEL, body]);
}

type Handler = (e: HhEvent) => void;

/**
 * One LISTEN connection per process, fanned out to every subscriber (each dashboard tab's SSE stream).
 * It reconnects with backoff if the connection drops.
 */
interface Listener {
  client: pg.Client | null;
  handlers: Set<Handler>;
  connecting: Promise<void> | null;
  retry: ReturnType<typeof setTimeout> | null;
}

const g = globalThis as unknown as { __hhListener?: Listener };

function listener(): Listener {
  g.__hhListener ??= { client: null, handlers: new Set(), connecting: null, retry: null };
  return g.__hhListener;
}

async function connect(L: Listener): Promise<void> {
  if (L.client || L.connecting) return L.connecting ?? undefined;
  L.connecting = (async () => {
    const client = new pg.Client({ connectionString: env().DATABASE_URL });
    client.on("notification", (msg) => {
      if (msg.channel !== EVENTS_CHANNEL || !msg.payload) return;
      let e: HhEvent;
      try {
        e = JSON.parse(msg.payload) as HhEvent;
      } catch {
        return;
      }
      for (const h of L.handlers) {
        try {
          h(e);
        } catch {}
      }
    });
    const drop = () => {
      if (L.client !== client) return;
      L.client = null;
      client.end().catch(() => {});
      if (L.handlers.size && !L.retry) {
        L.retry = setTimeout(() => {
          L.retry = null;
          void connect(L).catch(() => {});
        }, 2000);
      }
    };
    client.on("error", drop);
    client.on("end", drop);
    await client.connect();
    await client.query(`LISTEN ${EVENTS_CHANNEL}`);
    L.client = client;
  })().finally(() => {
    L.connecting = null;
  });
  return L.connecting;
}

/** Subscribes to events. Returns an unsubscribe function. */
export async function subscribe(handler: Handler): Promise<() => Promise<void>> {
  const L = listener();
  L.handlers.add(handler);
  await connect(L);
  return async () => {
    L.handlers.delete(handler);
    if (L.handlers.size === 0 && L.client) {
      const c = L.client;
      L.client = null;
      await c.end().catch(() => {});
    }
  };
}
