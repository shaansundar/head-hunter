export interface Salary {
  min: number | null;
  max: number | null;
  currency: string | null;
  /** year | month | hour */
  period: string | null;
}

const SYMBOL: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP", "₹": "INR", "¥": "JPY" };
const CODES = [
  "USD",
  "EUR",
  "GBP",
  "INR",
  "AED",
  "SGD",
  "CAD",
  "AUD",
  "CHF",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "SAR",
  "QAR",
  "MYR",
];

function num(s: string, mult?: string): number {
  let n = Number(s.replace(/[, ]/g, ""));
  const m = (mult ?? "").toLowerCase();
  if (m === "k") n *= 1_000;
  if (m === "m" || m === "mn") n *= 1_000_000;
  if (m === "l" || m === "lpa" || m === "lakh" || m === "lakhs") n *= 100_000;
  if (m === "cr" || m === "crore") n *= 10_000_000;
  return n;
}

/** Parses common salary strings: "$120k–$150k", "€5,000/month", "₹30 LPA", "USD 90,000 - 110,000 per year". */
export function parseSalary(text: string | null | undefined): Salary | null {
  if (!text) return null;
  const t = text.replace(/–|—/g, "-");
  const cur =
    Object.entries(SYMBOL).find(([s]) => t.includes(s))?.[1] ??
    CODES.find((c) => new RegExp(`\\b${c}\\b`, "i").test(t)) ??
    (/\b(lpa|lakh|crore)\b/i.test(t) ? "INR" : null);
  const re =
    /(\d[\d,. ]*\d|\d)\s*(k|m|mn|l|lpa|lakhs?|cr|crore)?\b(?:\s*(?:-|to)\s*[^\d]{0,4}(\d[\d,. ]*\d|\d)\s*(k|m|mn|l|lpa|lakhs?|cr|crore)?\b)?/i;
  const m = t.match(re);
  if (!m || !cur) return null;
  const min = num(m[1]!, m[2] ?? m[4]);
  const max = m[3] ? num(m[3], m[4] ?? m[2]) : null;
  if (!Number.isFinite(min) || min <= 0) return null;
  const period = /\b(hour|hr|hourly)\b/i.test(t)
    ? "hour"
    : /\b(month|monthly|mo)\b|\/\s?m(on)?\b/i.test(t)
      ? "month"
      : "year";
  return { min, max: max && max >= min ? max : null, currency: cur, period };
}

/** Rough USD-per-year equivalent for floor comparisons (static rates; good enough for a filter). */
const USD_RATE: Record<string, number> = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.27,
  INR: 0.012,
  AED: 0.27,
  SGD: 0.74,
  CAD: 0.73,
  AUD: 0.66,
  CHF: 1.12,
  SEK: 0.095,
  NOK: 0.093,
  DKK: 0.145,
  PLN: 0.25,
  SAR: 0.27,
  QAR: 0.27,
  MYR: 0.21,
  JPY: 0.0067,
};

export function annualUsd(s: Salary | null | undefined, use: "min" | "max" = "max"): number | null {
  if (!s?.currency) return null;
  const v = (use === "max" ? (s.max ?? s.min) : s.min) ?? null;
  if (v === null) return null;
  const rate = USD_RATE[s.currency];
  if (!rate) return null;
  const mult = s.period === "hour" ? 2000 : s.period === "month" ? 12 : 1;
  return v * mult * rate;
}
