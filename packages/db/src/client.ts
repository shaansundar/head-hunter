import { env } from "@hh/core";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Schema = typeof schema;
export type DB = NodePgDatabase<Schema>;

/**
 * Process-wide singletons. Next.js dev bundles each route separately, so module-level variables would create one
 * pool per route; keeping them on globalThis means one pool per process.
 */
const g = globalThis as unknown as { __hhPool?: pg.Pool; __hhDb?: DB; __hhPoolUrl?: string };

export function getPool(): pg.Pool {
  const url = env().DATABASE_URL;
  if (!g.__hhPool || g.__hhPoolUrl !== url) {
    g.__hhPool = new pg.Pool({
      connectionString: url,
      max: Number(process.env.HH_DB_POOL_MAX ?? 8),
      idleTimeoutMillis: 30_000,
    });
    g.__hhPool.on("error", () => {
      // idle client errors are reported by the next query
    });
    g.__hhPoolUrl = url;
    g.__hhDb = undefined;
  }
  return g.__hhPool;
}

export function getDb(): DB {
  if (!g.__hhDb) g.__hhDb = drizzle(getPool(), { schema });
  return g.__hhDb;
}

export async function closeDb(): Promise<void> {
  const p = g.__hhPool;
  g.__hhPool = undefined;
  g.__hhDb = undefined;
  g.__hhPoolUrl = undefined;
  await p?.end();
}

/** Run `fn` inside a transaction. */
export function tx<T>(fn: (t: Parameters<Parameters<DB["transaction"]>[0]>[0]) => Promise<T>): Promise<T> {
  return getDb().transaction(fn);
}
