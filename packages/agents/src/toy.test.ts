import { describe, expect, it } from "vitest";
import { partialMatch } from "./evals";
import { calculate, convertUnit } from "./toy";

describe("toy agent tools", () => {
  it("calculates without eval", () => {
    expect(calculate("(17 * 23) - 2^5")).toBe(359);
    expect(calculate("4.828032 + 0.5")).toBeCloseTo(5.328032);
    expect(() => calculate("process.exit()")).toThrow();
  });
  it("converts units", () => {
    expect(convertUnit(3, "mile", "kilometre")).toBeCloseTo(4.828032);
    expect(convertUnit(98.6, "Fahrenheit", "Celsius")).toBeCloseTo(37);
    expect(() => convertUnit(1, "mile", "kilogram")).toThrow();
  });
  it("partial-matches eval expectations", () => {
    expect(partialMatch({ answer: 5.328 }, { answer: 5.328032, explanation: "x" })).toBe(true);
    expect(partialMatch({ answer: 5 }, { answer: 6 })).toBe(false);
    expect(partialMatch(["a"], ["b", "A"])).toBe(true);
  });
});
