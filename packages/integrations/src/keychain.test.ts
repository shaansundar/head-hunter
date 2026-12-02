import { afterEach, describe, expect, it } from "vitest";
import { envNameFor, keychain } from "./keychain";

describe("keychain", () => {
  afterEach(() => {
    delete process.env.HH_TEST_SECRET;
  });
  it("maps account names to env vars", () => {
    expect(envNameFor("ANTHROPIC_API_KEY")).toBe("ANTHROPIC_API_KEY");
    expect(envNameFor("workday/acme")).toBe("WORKDAY_ACME");
  });
  it("prefers the env override", () => {
    process.env.HH_TEST_SECRET = "from-env";
    expect(keychain.get("hh_test_secret")).toBe("from-env");
  });
});
