import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

/** Tests never write into the owner's ~/.headhunter. */
const TEST_DATA_DIR = path.join(os.tmpdir(), "hh-test-data");

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
          exclude: ["**/*.int.test.ts", "**/node_modules/**"],
          env: {
            HH_DRY_RUN: "true",
            TZ: "Asia/Kolkata",
            HH_DATA_DIR: TEST_DATA_DIR,
            HH_BROWSER_HEADLESS: "true",
            HH_BROWSER_PACE: "none",
            // Agent tests script the Anthropic SDK (MockAnthropic); Claude Code tests opt in with a fake.
            HH_LLM_PROVIDER: "api",
          },
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["packages/*/src/**/*.int.test.ts", "apps/*/src/**/*.int.test.ts"],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          env: {
            HH_DRY_RUN: "true",
            TZ: "Asia/Kolkata",
            HH_DATA_DIR: TEST_DATA_DIR,
            HH_BROWSER_HEADLESS: "true",
            HH_BROWSER_PACE: "none",
            // Agent tests script the Anthropic SDK (MockAnthropic); Claude Code tests opt in with a fake.
            HH_LLM_PROVIDER: "api",
            DATABASE_URL: "postgres://headhunter:headhunter@127.0.0.1:5442/headhunter_test",
          },
        },
      },
    ],
  },
});
