import { defineConfig } from "@playwright/test";

export const E2E_DB = "postgres://headhunter:headhunter@127.0.0.1:5442/headhunter_test";
export const E2E_PORT = 3738;

/**
 * e2e suites (installed Google Chrome, headless):
 *  - dashboard pages: a dedicated Next.js server on 127.0.0.1:3738 against the *test* database
 *  - practice range: mock ATS forms in fixtures/ats-forms on 127.0.0.1:3739 (SPEC §20)
 * Never touches the owner's real database.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: { channel: "chrome", headless: true, trace: "retain-on-failure", baseURL: `http://127.0.0.1:${E2E_PORT}` },
  webServer: [
    {
      // The practice range (mock ATS forms) for apply flows.
      command: "pnpm exec tsx scripts/practice-range.ts",
      url: "http://127.0.0.1:3739/",
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 3_000 },
    },
    {
      // A production build (no dev file-watching or hot reload), started directly with node so Playwright can stop
      // it cleanly. Builds into its own dist dir so it never touches the dev server's .next.
      command: `node ./node_modules/next/dist/bin/next build && node ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p ${E2E_PORT}`,
      cwd: "./apps/web",
      url: `http://127.0.0.1:${E2E_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
      stdout: "pipe",
      env: {
        DATABASE_URL: E2E_DB,
        HH_DRY_RUN: "true",
        NEXT_DIST_DIR: ".next-e2e",
        HH_DATA_DIR: "/tmp/hh-e2e-data",
        HH_LLM_PROVIDER: "api",
      },
    },
  ],
});
