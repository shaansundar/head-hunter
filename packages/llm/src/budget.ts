import { getSetting, publish } from "@hh/db";
import { BudgetExceededError } from "./errors";
import { spentToday } from "./tracing";

/** Checks the daily Claude cap before a call. Critical agents (applying approved items) continue past it. */
export async function checkDailyBudget(
  agent: string,
  opts: { critical?: boolean; maxDailyUsd?: number } = {},
): Promise<void> {
  const caps = await getSetting("caps");
  const spent = await spentToday();
  if (spent >= caps.claude.dailyUsd * caps.claude.warnRatio) {
    await publish({ type: "budget.warning", scope: "claude.daily", spent, cap: caps.claude.dailyUsd });
  }
  if (!opts.critical && spent >= caps.claude.dailyUsd) {
    throw new BudgetExceededError(
      "day",
      `Daily Claude cap reached ($${spent.toFixed(2)} of $${caps.claude.dailyUsd}).`,
    );
  }
  if (opts.maxDailyUsd !== undefined) {
    const mine = await spentToday(agent);
    if (mine >= opts.maxDailyUsd) {
      throw new BudgetExceededError("agent", `Daily cap for ${agent} reached ($${mine.toFixed(2)}).`);
    }
  }
}
