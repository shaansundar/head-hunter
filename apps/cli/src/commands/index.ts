import type { Command } from "commander";
import { registerBrowser } from "./browser";
import { registerComms } from "./comms";
import { registerCosts } from "./costs";
import { registerLlm } from "./llm";
import { registerOps } from "./ops";
import { registerOutreach } from "./outreach";
import { registerRun } from "./run";
import { registerSources } from "./sources";

/** Commands added by later phases register here. */
export function registerCommands(program: Command): void {
  registerRun(program);
  registerSources(program);
  registerComms(program);
  registerBrowser(program);
  registerOutreach(program);
  registerCosts(program);
  registerLlm(program);
  registerOps(program);
}
