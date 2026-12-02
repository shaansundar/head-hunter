import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { repoRoot } from "./paths";

let loaded = false;

/** Loads the repo-root `.env.local` (non-secret config only) once. Existing env vars win. */
export function loadEnvFiles(): void {
  if (loaded) return;
  loaded = true;
  for (const name of [".env.local", ".env"]) {
    const file = path.join(repoRoot(), name);
    if (fs.existsSync(file)) {
      try {
        process.loadEnvFile(file);
      } catch {
        // ignore malformed env files; zod validation reports missing values
      }
    }
  }
}

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === "boolean" ? v : !["false", "0", "no", "off"].includes(v.toLowerCase())));

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DATABASE_URL: z.string().default("postgres://headhunter:headhunter@127.0.0.1:5442/headhunter"),
  /** Global dry-run lock. While true, no gateway action performs its irreversible step. */
  HH_DRY_RUN: bool.default(true),
  HH_DATA_DIR: z.string().optional(),
  HH_WEB_URL: z.string().default("http://127.0.0.1:3737"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
  HH_TELEGRAM_DISABLED: bool.default(false),
  /** Headed Chrome by default (SPEC §17): the owner can watch and step in. Tests run headless. */
  HH_BROWSER_HEADLESS: bool.default(false),
  /** Pacing profile override: human (logged-in sites), light (anonymous ATS forms), none (tests). */
  HH_BROWSER_PACE: z.enum(["auto", "human", "light", "none"]).default("auto"),
  /** Overrides Settings → llm.provider (tests pin `api`, which runs against the scripted Anthropic mock). */
  HH_LLM_PROVIDER: z.enum(["claude_code", "api"]).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  loadEnvFiles();
  cached = EnvSchema.parse(process.env);
  return cached;
}

/** For tests: drop the cached env so changes to process.env are picked up. */
export function resetEnvCache(): void {
  cached = undefined;
}
