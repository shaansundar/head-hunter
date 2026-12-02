import { describe, expect, it } from "vitest";
import { fromIST, istDateKey, istParts, isWithinWindow, nextWindowStart, startOfDayIST, startOfWeekIST } from "./time";

describe("IST time helpers", () => {
  it("round-trips IST wall clock", () => {
    const d = fromIST(2026, 11, 30, 8, 30);
    expect(d.toISOString()).toBe("2026-11-30T03:00:00.000Z");
    expect(istParts(d)).toMatchObject({ year: 2026, month: 11, day: 30, hour: 8, minute: 30 });
  });
  it("computes day and week starts in IST", () => {
    const d = fromIST(2026, 12, 2, 1, 0); // Wednesday 01:00 IST = Tuesday 19:30 UTC
    expect(startOfDayIST(d).toISOString()).toBe(fromIST(2026, 12, 2).toISOString());
    expect(startOfWeekIST(d).toISOString()).toBe(fromIST(2026, 11, 30).toISOString());
    expect(istDateKey(d)).toBe("2026-12-02");
  });
  it("handles windows with weekdays and zones", () => {
    const w = { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] };
    expect(isWithinWindow(fromIST(2026, 12, 5, 10, 0), w)).toBe(false); // Saturday
    expect(isWithinWindow(fromIST(2026, 12, 4, 10, 0), w)).toBe(true);
    expect(nextWindowStart(fromIST(2026, 12, 5, 10, 0), w)?.toISOString()).toBe(
      fromIST(2026, 12, 7, 9, 0).toISOString(),
    );
    expect(isWithinWindow(fromIST(2026, 12, 2, 12, 0), { startHour: 9, endHour: 18, tz: "Europe/Berlin" })).toBe(false);
  });
});
