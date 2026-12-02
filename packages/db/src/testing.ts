import { env } from "@hh/core";
import { sql } from "drizzle-orm";
import { getDb, getPool } from "./client";
import { runMigrations } from "./migrate";

let migrated = false;

/** Integration-test helper: migrate the *_test database and truncate every domain table. */
export async function resetTestDb(): Promise<void> {
  const url = env().DATABASE_URL;
  if (!/_test(\?|$)/.test(url)) throw new Error(`refusing to reset a non-test database: ${url}`);
  if (!migrated) {
    await runMigrations();
    migrated = true;
  }
  const { rows } = await getPool().query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'public' and tablename <> '__drizzle_migrations'",
  );
  if (rows.length > 0) {
    await getDb().execute(
      sql.raw(`truncate ${rows.map((r) => `"${r.tablename}"`).join(", ")} restart identity cascade`),
    );
  }
  // Leftover queue jobs from earlier runs would leak into tests that fetch from a queue.
  const { rows: boss } = await getPool().query<{ n: number }>(
    "select count(*)::int as n from information_schema.tables where table_schema = 'pgboss' and table_name = 'job'",
  );
  if (boss[0]?.n) await getPool().query("delete from pgboss.job");
}
