import { FormQuestion } from "@hh/core";
import { describe, expect, it } from "vitest";
import { logisticsValue } from "./answers";

const q = (label: string, type: FormQuestion["type"] = "text") =>
  FormQuestion.parse({ key: "k", label, type, required: true });

const facts = {
  current_ctc: { amount: 96000, currency: "USD" },
  expected_ctc: { min: 9_600_000, max: 12_000_000, currency: "INR" },
  notice_period_days: 0,
};

describe("logistics answers on application forms", () => {
  it("writes pay readably, or as a number for numeric fields", () => {
    expect(logisticsValue(q("Current CTC"), facts)).toBe("USD 96,000 a year");
    expect(logisticsValue(q("Current salary", "number"), facts)).toBe(96000);
    expect(logisticsValue(q("Expected CTC"), facts)).toBe("INR 96,00,000–1,20,00,000 a year");
    expect(logisticsValue(q("Expected CTC (LPA)", "number"), facts)).toBe(96);
    expect(logisticsValue(q("Expected CTC in INR", "number"), facts)).toBe(9_600_000);
  });

  it("leaves pay asked in another currency for drafting instead of converting it", () => {
    expect(logisticsValue(q("Expected salary (USD)", "number"), facts)).toBeNull();
    expect(logisticsValue(q("Current salary in €"), facts)).toBeNull();
    expect(logisticsValue(q("Current compensation (USD)"), facts)).toBe("USD 96,000 a year");
  });

  it("derives the start date from the notice period when none is on file", () => {
    expect(logisticsValue(q("Earliest start date"), facts)).toBe("Immediately");
    expect(logisticsValue(q("When can you join?"), { notice_period_days: 30 })).toBe("Within 30 days of an offer");
    expect(logisticsValue(q("Earliest start date"), { earliest_start_date: "Within a month" })).toBe("Within a month");
    expect(logisticsValue(q("Earliest start date"), {})).toBeNull();
    expect(logisticsValue(q("Notice period"), facts)).toBe("Immediately");
  });

  it("keeps text values as they are and ignores unrelated questions", () => {
    expect(logisticsValue(q("Are you willing to relocate?"), { willing_to_relocate: "Yes, including abroad" })).toBe(
      "Yes, including abroad",
    );
    expect(logisticsValue(q("Why do you want to join us?"), facts)).toBeNull();
  });
});
