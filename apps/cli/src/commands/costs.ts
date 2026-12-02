import type { Command } from "commander";

/** Real cost per application vs the SPEC §16.5 estimate (feeds open question O5: cheaper models for bulk agents?). */
export function registerCosts(program: Command) {
  program
    .command("costs")
    .description("Actual Claude + Monid cost per submitted application, by agent, against the $1–3 estimate")
    .action(async () => {
      const { costPerApplication, getPool } = await import("@hh/db");
      const c = await costPerApplication();
      const byAgent = (
        await getPool().query<{ agent: string; runs: number; usd: number }>(
          "select agent, count(*)::int as runs, coalesce(sum(cost_usd),0)::float as usd from agent_runs where started_at >= now() - interval '30 days' group by 1 order by usd desc",
        )
      ).rows;
      console.log(`Submitted applications: ${c.applications}`);
      console.log(`Claude: $${c.claudeUsd.toFixed(2)}   Monid: $${c.monidUsd.toFixed(2)}`);
      console.log(
        c.perApplication === null
          ? "No submitted applications yet."
          : `Per application: $${c.perApplication.toFixed(2)}  (estimate $${c.estimate.low}–${c.estimate.high})`,
      );
      console.log("\nLast 30 days by agent:");
      for (const a of byAgent)
        console.log(`  ${a.agent.padEnd(18)} ${String(a.runs).padStart(5)} runs  $${a.usd.toFixed(2)}`);
      const bulk = byAgent
        .filter((a) => a.agent === "scorer" || a.agent === "inbox_triage")
        .reduce((s, a) => s + a.usd, 0);
      const total = byAgent.reduce((s, a) => s + a.usd, 0);
      if (total > 0)
        console.log(
          `\nScorer + Inbox Triage are ${Math.round((bulk / total) * 100)}% of spend (open question O5: they could move to a cheaper model in Settings → Models).`,
        );
    });
}
