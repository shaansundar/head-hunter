/**
 * Agent golden-set evals: `pnpm eval <agent> [--filter text]`.
 * Runs fixtures/evals/<agent>/*.json through the agent and prints a score table. Uses real model calls: your
 * Claude plan's quota on the Claude Code provider, or API credits on the API provider.
 * Package evals (tailor, package_fit) build real packages, so they run on the isolated headhunter_test database.
 */
const ISOLATED = new Set(["tailor", "package_fit"]);
const TEST_DB = "postgres://headhunter:headhunter@127.0.0.1:5442/headhunter_test";

async function main() {
  const [agent, ...rest] = process.argv.slice(2);
  if (!agent) {
    console.error("usage: pnpm eval <agent> [--filter text]");
    process.exit(2);
  }
  // Must happen before anything reads the environment or opens a pool.
  if (ISOLATED.has(agent)) {
    process.env.DATABASE_URL = TEST_DB;
    process.env.HH_ALLOW_LIVE_LLM = "1"; // an eval is a deliberate real run on the test database
    process.env.HH_DATA_DIR = process.env.HH_EVAL_DATA_DIR ?? "/tmp/hh-eval-data";
  }
  const { llmAvailable, llmProvider } = await import("@hh/llm");
  if (!(await llmAvailable())) {
    console.error(
      (await llmProvider()) === "api"
        ? "No Anthropic credentials. Set ANTHROPIC_API_KEY (env or `pnpm hh secret:set ANTHROPIC_API_KEY`)."
        : "Claude Code is not available. Run `pnpm hh doctor`.",
    );
    process.exit(2);
  }
  const { formatEvalTable, runEval } = await import("@hh/agents");
  const { closeDb } = await import("@hh/db");
  try {
    const fi = rest.indexOf("--filter");
    const { rows, summary } = await runEval(agent, { filter: fi >= 0 ? rest[fi + 1] : undefined });
    if (rows.length === 0) console.log(`No cases in fixtures/evals/${agent}/`);
    else console.log(formatEvalTable(agent, rows));
    if (summary) console.log(summary);
  } finally {
    await closeDb();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
