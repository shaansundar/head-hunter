import { createLogger } from "@hh/core";
import { UsageLimitError } from "@hh/llm";
import type { Job } from "pg-boss";
import { describe, expect, it, vi } from "vitest";
import type { WorkerContext } from "./context";
import { runJob } from "./registry";

const ctx = { log: createLogger("test") } as unknown as WorkerContext;
const job = { id: "j1", name: "package.build", data: { matchId: "m1" } } as unknown as Job<unknown>;

describe("runJob", () => {
  it("defers a job that hit the Claude usage limit to just after the reset, without failing it", async () => {
    const retryAt = new Date(Date.now() + 3 * 3600_000);
    const send = vi.fn(async () => "j2");
    const out = await runJob(
      "package.build",
      async () => {
        throw new UsageLimitError(retryAt, "five_hour");
      },
      job,
      ctx,
      send as never,
    );
    expect(send).toHaveBeenCalledWith("package.build", { matchId: "m1" }, { startAfter: expect.any(Date) });
    const startAfter = (send.mock.calls[0] as unknown as [string, object, { startAfter: Date }])[2].startAfter;
    expect(startAfter.getTime() - retryAt.getTime()).toBe(60_000);
    expect(out).toMatchObject({ next: "j2" });
  });

  it("rethrows other errors so pg-boss retries as before", async () => {
    const send = vi.fn();
    await expect(
      runJob(
        "package.build",
        async () => {
          throw new Error("boom");
        },
        job,
        ctx,
        send as never,
      ),
    ).rejects.toThrow("boom");
    expect(send).not.toHaveBeenCalled();
  });
});
