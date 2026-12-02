import { describe, expect, it } from "vitest";
import {
  applicationMachine,
  humanTaskMachine,
  InvalidTransitionError,
  outreachMachine,
  postingMachine,
} from "./machines";

describe("state machines", () => {
  it("posting follows the SPEC §6.3 path", () => {
    expect(postingMachine.can("discovered", "eligible")).toBe(true);
    expect(postingMachine.can("eligible", "scored")).toBe(true);
    expect(postingMachine.can("scored", "shortlisted")).toBe(true);
    expect(postingMachine.can("closed", "eligible")).toBe(false);
  });

  it("application allows the retry and human loops", () => {
    expect(applicationMachine.can("in_progress", "needs_human")).toBe(true);
    expect(applicationMachine.can("needs_human", "queued")).toBe(true);
    expect(applicationMachine.can("failed", "queued")).toBe(true);
    expect(applicationMachine.can("pending_approval", "rejected_by_user")).toBe(true);
    expect(applicationMachine.can("submitted", "queued")).toBe(false);
    expect(() => applicationMachine.assert("draft", "submitted")).toThrow(InvalidTransitionError);
  });

  it("outreach cancels on reply and human tasks only move forward", () => {
    expect(outreachMachine.can("sent", "replied")).toBe(true);
    expect(outreachMachine.can("followup_due", "cancelled")).toBe(true);
    expect(outreachMachine.can("cancelled", "sent")).toBe(false);
    expect(humanTaskMachine.can("open", "notified")).toBe(true);
    expect(humanTaskMachine.can("resolved", "open")).toBe(false);
  });

  it("every target state is a declared state", () => {
    const machines = [postingMachine, applicationMachine, outreachMachine, humanTaskMachine] as unknown as {
      states: string[];
      next: (s: string) => readonly string[];
    }[];
    for (const m of machines) {
      for (const s of m.states) for (const t of m.next(s)) expect(m.states).toContain(t);
    }
  });
});
