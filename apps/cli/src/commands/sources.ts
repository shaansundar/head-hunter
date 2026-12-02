import type { Command } from "commander";

export function registerSources(program: Command) {
  program
    .command("sources:list")
    .description("List job sources with health")
    .action(async () => {
      const { getDb, sources } = await import("@hh/db");
      for (const s of await getDb().select().from(sources)) {
        console.log(
          `${s.enabled ? "✓" : "✗"} ${s.type.padEnd(16)} ${s.key.padEnd(34)} ${s.health.status.padEnd(8)} last=${s.health.lastCount} ${s.health.lastError ?? ""}`,
        );
      }
    });

  program
    .command("sources:add <type> <key>")
    .description("Add a source (e.g. greenhouse gitlab, lever spotify, workday workday.wd5/Workday)")
    .option("--company <name>", "company name for ATS sources")
    .action(async (type: string, key: string, opts: { company?: string }) => {
      const { getDb, sources } = await import("@hh/db");
      const { getConnector } = await import("@hh/sources");
      const c = getConnector(type);
      await getDb()
        .insert(sources)
        .values({
          type,
          key,
          config: opts.company ? { companyName: opts.company } : {},
          cadenceMinutes: c.cadenceMinutes,
        })
        .onConflictDoNothing();
      console.log(`added ${type}:${key}`);
    });

  program
    .command("sources:sweep")
    .description("Sweep sources now (all enabled, or one type), then report")
    .option("--type <type>", "only this connector type")
    .option("--limit <n>", "max postings per source", (v) => Number(v))
    .action(async (opts: { type?: string; limit?: number }) => {
      const { eq, getDb, sources } = await import("@hh/db");
      const { runSource, syncSources } = await import("@hh/sources");
      await syncSources();
      const rows = await getDb().select().from(sources).where(eq(sources.enabled, true));
      for (const s of rows.filter((r) => !opts.type || r.type === opts.type)) {
        const r = await runSource(s.id, { limit: opts.limit });
        console.log(
          `${s.type.padEnd(16)} ${s.key.padEnd(30)} fetched=${r.fetched} new=${r.created} merged=${r.merged} closed=${r.closed} eligible=${r.filter.eligible} filtered=${r.filter.filtered}${r.error ? ` ERROR ${r.error}` : ""}`,
        );
      }
    });
}
