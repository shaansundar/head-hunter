"use client";

import { useRouter } from "next/navigation";
import * as React from "react";

export interface LiveEvent {
  type: string;
  at?: string;
  [k: string]: unknown;
}

type Listener = (e: LiveEvent) => void;
const LiveContext = React.createContext<{ subscribe: (l: Listener) => () => void; connected: boolean }>({
  subscribe: () => () => {},
  connected: false,
});

/** One EventSource for the whole dashboard (SSE fed by Postgres LISTEN/NOTIFY). */
export function LiveProvider({ children }: { children: React.ReactNode }) {
  const listeners = React.useRef(new Set<Listener>());
  const [connected, setConnected] = React.useState(false);
  React.useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      es = new EventSource("/api/events");
      es.onopen = () => setConnected(true);
      es.onmessage = (m) => {
        try {
          const e = JSON.parse(m.data) as LiveEvent;
          for (const l of listeners.current) l(e);
        } catch {}
      };
      es.onerror = () => {
        setConnected(false);
        es?.close();
        retry = setTimeout(open, 3000);
      };
    };
    open();
    return () => {
      clearTimeout(retry);
      es?.close();
    };
  }, []);
  const subscribe = React.useCallback((l: Listener) => {
    listeners.current.add(l);
    return () => listeners.current.delete(l);
  }, []);
  return <LiveContext.Provider value={{ subscribe, connected }}>{children}</LiveContext.Provider>;
}

export function useLive(handler: Listener, deps: React.DependencyList = []) {
  const { subscribe } = React.useContext(LiveContext);
  React.useEffect(() => subscribe(handler), [subscribe, ...deps]);
}

export function useLiveConnected() {
  return React.useContext(LiveContext).connected;
}

/** Re-renders server components when matching events arrive (debounced). */
export function AutoRefresh({ types, prefix }: { types?: string[]; prefix?: string[] }) {
  const router = useRouter();
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLive((e) => {
    const hit = (types?.includes(e.type) ?? false) || (prefix?.some((p) => e.type.startsWith(p)) ?? false);
    if (!hit) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => router.refresh(), 400);
  });
  return null;
}
