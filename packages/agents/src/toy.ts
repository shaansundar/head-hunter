import { defineAgent, runAgent, tool } from "@hh/llm";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

/** Factors to a base unit per dimension. Temperatures are handled separately. */
const UNITS: Record<string, { dim: string; factor: number }> = {
  metre: { dim: "length", factor: 1 },
  kilometre: { dim: "length", factor: 1000 },
  mile: { dim: "length", factor: 1609.344 },
  foot: { dim: "length", factor: 0.3048 },
  inch: { dim: "length", factor: 0.0254 },
  yard: { dim: "length", factor: 0.9144 },
  "nautical mile": { dim: "length", factor: 1852 },
  kilogram: { dim: "mass", factor: 1 },
  pound: { dim: "mass", factor: 0.45359237 },
  ounce: { dim: "mass", factor: 0.028349523125 },
  stone: { dim: "mass", factor: 14 * 0.45359237 },
  tonne: { dim: "mass", factor: 1000 },
  litre: { dim: "volume", factor: 1 },
  "US gallon": { dim: "volume", factor: 3.785411784 },
  "imperial gallon": { dim: "volume", factor: 4.54609 },
  second: { dim: "time", factor: 1 },
  minute: { dim: "time", factor: 60 },
  hour: { dim: "time", factor: 3600 },
  day: { dim: "time", factor: 86400 },
};

export function convertUnit(value: number, from: string, to: string): number {
  const temps = ["kelvin", "Celsius", "Fahrenheit"];
  if (temps.includes(from) && temps.includes(to)) {
    const c = from === "Celsius" ? value : from === "kelvin" ? value - 273.15 : ((value - 32) * 5) / 9;
    return to === "Celsius" ? c : to === "kelvin" ? c + 273.15 : (c * 9) / 5 + 32;
  }
  const a = UNITS[from];
  const b = UNITS[to];
  if (!a || !b) throw new Error(`unknown unit: ${!a ? from : to}`);
  if (a.dim !== b.dim) throw new Error(`cannot convert ${a.dim} to ${b.dim}`);
  return (value * a.factor) / b.factor;
}

/** Safe arithmetic evaluator: numbers, + - * / ^, parentheses. No eval. */
export function calculate(expression: string): number {
  const tokens = expression.match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|[-+*/^()]/gi);
  if (!tokens || tokens.join("") !== expression.replace(/\s+/g, "")) throw new Error("invalid expression");
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const primary = (): number => {
    const t = next();
    if (t === "(") {
      const v = sum();
      if (next() !== ")") throw new Error("missing )");
      return v;
    }
    if (t === "-") return -primary();
    if (t === undefined || Number.isNaN(Number(t))) throw new Error(`unexpected ${t}`);
    return Number(t);
  };
  const power = (): number => {
    const base = primary();
    if (peek() === "^") {
      next();
      return base ** power();
    }
    return base;
  };
  const product = (): number => {
    let v = power();
    while (peek() === "*" || peek() === "/") v = next() === "*" ? v * power() : v / power();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (peek() === "+" || peek() === "-") v = next() === "+" ? v + product() : v - product();
    return v;
  };
  const v = sum();
  if (i !== tokens.length) throw new Error("trailing tokens");
  return v;
}

export const ToyResult = z.object({
  answer: z.number(),
  explanation: z.string(),
  toolsUsed: z.array(z.string()),
});

export const toyAgent = defineAgent({
  name: "toy",
  prompt: prompt("toy"),
  output: ToyResult,
  tools: () => [
    tool({
      name: "calculate",
      description: "Evaluate an arithmetic expression with + - * / ^ and parentheses. Returns the number.",
      input: z.object({ expression: z.string().describe("e.g. (4.8 + 0.5) * 2") }),
      run: async ({ expression }) => ({ result: calculate(expression) }),
    }),
    tool({
      name: "convert_unit",
      description: "Convert a value between two units from the unit reference table (canonical names).",
      input: z.object({ value: z.number(), from: z.string(), to: z.string() }),
      run: async ({ value, from, to }) => ({ result: convertUnit(value, from, to) }),
    }),
  ],
  limits: { maxIterations: 12, maxCostUsd: 0.5 },
  task: async (input: { question: string }) => input.question,
});

registerAgent({
  name: "toy",
  description: "Runtime smoke test: a calculator with two tools.",
  input: z.object({ question: z.string() }),
  run: (input, opts) => runAgent(toyAgent, input, opts),
});
