import type { Command } from "commander";

/**
 * LLM provider commands (ADR 005):
 *   hh llm:status [--live]          provider, Claude Code login and plan, usage windows, pause
 *   hh llm:provider <claude_code|api>
 *   hh llm:resume                    clear a usage-limit pause early (jobs already deferred keep their time)
 */
export function registerLlm(program: Command) {
  program
    .command("llm:status")
    .description("Show the LLM provider, Claude Code login, usage windows and any usage-limit pause")
    .option("--live", "also run one tiny Haiku call through the real runtime (uses a little of your plan's quota)")
    .action(async (opts: { live?: boolean }) => {
      const { llmProvider, claudeCodeAccount, activeLlmPause, llmLiveCheck } = await import("@hh/llm");
      const { getSetting, closeDb } = await import("@hh/db");
      try {
        const provider = await llmProvider();
        console.log(`provider: ${provider}`);
        if (provider === "claude_code") {
          const acct = await claudeCodeAccount();
          console.log(
            acct.error
              ? `login: ✗ ${acct.error}`
              : `login: ✓ claude.ai${acct.subscriptionType ? ` (${acct.subscriptionType})` : ""}${acct.tokenSource ? ` via ${acct.tokenSource}` : ""}`,
          );
          const usage = await getSetting("claude_usage");
          const fmt = (u: typeof usage.fiveHour) =>
            u
              ? `${u.utilization == null ? "?" : Math.round(u.utilization * 100)}% (resets ${u.resetsAt ?? "?"})`
              : "n/a";
          console.log(`usage: 5-hour ${fmt(usage.fiveHour)} · week ${fmt(usage.sevenDay)}`);
        }
        const pause = await activeLlmPause();
        console.log(pause ? `paused until ${pause.until.toISOString()} (${pause.reason ?? "limit"})` : "not paused");
        const models = await getSetting("agents");
        console.log(
          `models: ${Object.entries(models)
            .map(([a, c]) => `${a}=${c.model.replace("claude-", "")}/${c.effort}`)
            .join(" ")}`,
        );
        if (opts.live) {
          const r = await llmLiveCheck();
          console.log(`live call: ${r.status} in ${r.ms} ms${r.error ? ` (${r.error})` : ""} run ${r.runId}`);
          if (r.status !== "succeeded") process.exitCode = 1;
        }
      } finally {
        await closeDb();
      }
    });

  program
    .command("llm:provider <provider>")
    .description("Choose where agents run: claude_code (your claude.ai login) or api (an Anthropic API key)")
    .action(async (provider: string) => {
      const { LlmProvider } = await import("@hh/core");
      const { getSetting, setSetting, closeDb } = await import("@hh/db");
      const p = LlmProvider.safeParse(provider);
      if (!p.success) {
        console.error("provider must be claude_code or api");
        process.exitCode = 2;
        return;
      }
      try {
        const cur = await getSetting("llm");
        await setSetting("llm", { ...cur, provider: p.data });
        console.log(
          `LLM provider: ${p.data}${process.env.HH_LLM_PROVIDER ? ` (HH_LLM_PROVIDER=${process.env.HH_LLM_PROVIDER} overrides it)` : ""}`,
        );
      } finally {
        await closeDb();
      }
    });

  program
    .command("llm:resume")
    .description("Clear a Claude usage-limit pause early")
    .action(async () => {
      const { clearLlmPause } = await import("@hh/llm");
      const { closeDb } = await import("@hh/db");
      try {
        await clearLlmPause();
        console.log("Model work un-paused. Jobs deferred to the reset time still start then.");
      } finally {
        await closeDb();
      }
    });
}
