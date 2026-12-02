import path from "node:path";
import { fileURLToPath } from "node:url";
import { type LoadedPrompt, loadPrompt } from "@hh/llm";

const PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../prompts");

/** Loads `packages/agents/prompts/<name>.md` (content hash = prompt_version). */
export function prompt(name: string): LoadedPrompt {
  return loadPrompt(path.join(PROMPTS_DIR, `${name}.md`));
}
