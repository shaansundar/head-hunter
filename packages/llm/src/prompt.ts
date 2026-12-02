import { createHash } from "node:crypto";
import fs from "node:fs";

export interface LoadedPrompt {
  text: string;
  version: string;
  path: string;
}

const cache = new Map<string, LoadedPrompt>();

/** Loads a prompt file. Its content hash becomes agent_runs.prompt_version. Prompts must stay frozen (no timestamps). */
export function loadPrompt(absPath: string): LoadedPrompt {
  const hit = cache.get(absPath);
  if (hit) return hit;
  const text = fs.readFileSync(absPath, "utf8").trim();
  const version = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const p = { text, version, path: absPath };
  cache.set(absPath, p);
  return p;
}
