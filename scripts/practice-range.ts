/**
 * The practice range (SPEC §20): mock ATS forms on http://127.0.0.1:3739 (override with PORT).
 * `pnpm range` to try forms by hand; Playwright starts it for the e2e suite.
 */
import { startPracticeRange } from "@hh/browser/testing/range-server";

const port = Number(process.env.PORT ?? 3739);
startPracticeRange(port).then((r) => {
  console.log(`practice range on ${r.url}`);
  const stop = () => r.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
});
