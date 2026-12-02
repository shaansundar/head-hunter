import { seed } from "./helpers";

/** Migrates and empties the test database before the e2e run. */
export default async function globalSetup() {
  seed("reset");
}
