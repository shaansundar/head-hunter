import { describe, expect, it } from "vitest";
import { formatMoney, moneyNumber, type QWidget, storedValue, toWholeUnits } from "./questionnaire";
import { cleanExclusions, sameRole } from "./tracks";

// Titles the Strategist actually proposed for one candidate across four runs (2026-12-02).
const SAME: [string, string][] = [
  [
    "Lead Frontend Engineer, Web3 (DeFi / Trading / Prediction Markets)",
    "Lead / Head of Frontend – Web3 Trading & DeFi",
  ],
  [
    "Lead Frontend Engineer, Web3 (Perps, Prediction Markets, DeFi Trading)",
    "Lead / Head of Frontend – Web3 Trading & DeFi",
  ],
  ["Product Manager, Web3 / DeFi (Trading, Wallets, Stablecoins)", "Product Manager – DeFi / Trading / Wallets"],
  [
    "Product Manager – Web3 / DeFi (Trading, Prediction Markets, Wallets)",
    "Product Manager – DeFi / Trading / Wallets",
  ],
  [
    "Solutions Engineer / Solutions Architect – Wallet, AA & Stablecoin Infrastructure",
    "Solutions Engineer / Solutions Architect – Wallets, Account Abstraction & Stablecoin Infrastructure",
  ],
  ["Developer Relations Lead / Developer Advocate (Web3)", "Developer Relations Lead / Developer Advocate – Web3"],
  [
    "Founder's Office / Chief of Staff (Crypto, Fintech & AI startups)",
    "Founder's Office / Chief of Staff – Crypto or AI startup",
  ],
  [
    "Applied AI Engineer / AI Product Engineer (agents & harnesses)",
    "Forward Deployed / Applied AI Engineer (agentic tooling, TypeScript)",
  ],
  [
    "Applied AI Engineer / Forward Deployed Engineer (TypeScript agents & harnesses)",
    "Forward Deployed / Applied AI Engineer (agentic tooling, TypeScript)",
  ],
  ["Senior Data Engineer", "Data Engineer"],
];

const DIFFERENT: [string, string][] = [
  ["Applied AI Engineer / AI Product Engineer (agents & harnesses)", "Product Manager – DeFi / Trading / Wallets"],
  ["Lead Frontend Engineer, Web3", "Full-stack Web3 Engineer"],
  ["Lead Frontend Engineer, Web3", "Design Engineer"],
  ["Solutions Engineer / Solutions Architect", "Sales Engineer"],
  ["Product Manager – DeFi", "Product Designer"],
  ["Developer Relations Lead / Developer Advocate (Web3)", "Founder's Office / Chief of Staff"],
  ["Frontend Engineer", "Backend Engineer"],
];

describe("sameRole", () => {
  it.each(SAME)("%s ≈ %s", (a, b) => {
    expect(sameRole(a, b)).toBe(true);
    expect(sameRole(b, a)).toBe(true);
  });
  it.each(DIFFERENT)("%s ≠ %s", (a, b) => {
    expect(sameRole(a, b)).toBe(false);
    expect(sameRole(b, a)).toBe(false);
  });
});

describe("cleanExclusions", () => {
  it("drops place and work-mode words, keeps the rest", () => {
    expect(
      cleanExclusions([
        "intern",
        "onsite",
        "onsite only",
        "on-site",
        "In-office",
        "hybrid",
        "relocation required",
        "onsite outside Bengaluru",
        "US only",
        "principal",
        "Founder's Office",
      ]),
    ).toEqual(["intern", "US only", "principal", "Founder's Office"]);
  });
});

const w = (p: Partial<QWidget>): QWidget => ({
  type: "short_text",
  options: null,
  unit: null,
  currency: null,
  placeholder: null,
  ...p,
});

describe("storedValue", () => {
  const opts = [
    { value: "pure_ic", label: "Individual contributor only, no leadership" },
    { value: "full_onsite", label: "Five days a week onsite" },
  ];
  it("stores select labels instead of codes", () => {
    expect(storedValue(w({ type: "single_select", options: opts }), "pure_ic")).toBe(
      "Individual contributor only, no leadership",
    );
    expect(storedValue(w({ type: "multi_select", options: opts }), ["pure_ic", "full_onsite"])).toEqual([
      "Individual contributor only, no leadership",
      "Five days a week onsite",
    ]);
    expect(storedValue(w({ type: "single_select", options: opts }), "something else")).toBe("something else");
  });
  it("turns a number with a currency into whole units", () => {
    expect(storedValue(w({ type: "number", unit: "LPA", currency: "INR" }), 30)).toEqual({
      amount: 3_000_000,
      currency: "INR",
    });
    expect(storedValue(w({ type: "number", unit: "days" }), 30)).toBe(30);
  });
});

describe("money", () => {
  it("converts units", () => {
    expect(toWholeUnits(12.5, "LPA")).toBe(1_250_000);
    expect(toWholeUnits(1.2, "Cr")).toBe(12_000_000);
    expect(toWholeUnits(96, "k")).toBe(96_000);
    expect(toWholeUnits(96000, null)).toBe(96000);
  });
  it("formats amounts and ranges", () => {
    expect(formatMoney({ amount: 96000, currency: "USD" })).toBe("USD 96,000 a year");
    expect(formatMoney({ min: 9_600_000, max: 12_000_000, currency: "INR" })).toBe("INR 96,00,000–1,20,00,000 a year");
    expect(formatMoney({ min: 9_600_000, max: null, currency: "INR" })).toBe("INR 96,00,000 or more a year");
    expect(formatMoney("negotiable")).toBe("negotiable");
  });
  it("gives a number for numeric form fields", () => {
    expect(moneyNumber({ amount: 96000, currency: "USD" })).toBe(96000);
    expect(moneyNumber({ min: 9_600_000, max: 12_000_000, currency: "INR" })).toBe(9_600_000);
    expect(moneyNumber("abc")).toBeNull();
  });
});
