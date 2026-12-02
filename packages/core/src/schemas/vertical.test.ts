import { describe, expect, it } from "vitest";
import {
  answerText,
  describeAgentSteps,
  emptyVerticalState,
  FIT_QID,
  OVERLAP_QID,
  planQuestions,
  sanitizeVerticalQuestions,
  searchAdditions,
  stripRefs,
  type VerticalQuestion,
  type VerticalState,
  verticalDecision,
  widenSearch,
} from "./vertical";

const W = { options: null, unit: null, currency: null, placeholder: null };
const select = (...vals: string[]) => ({
  ...W,
  type: "single_select" as const,
  options: vals.map((v) => ({ value: v, label: v.toUpperCase() })),
});

const fit = (level: "strong" | "partial" | "weak") => ({
  level,
  summary: "Ran partner integrations [f_ab12cd], but never sold.",
  gaps: [
    { skill: "Demos", severity: "minor" as const, mitigation: "Record one" },
    { skill: "Quota", severity: "major" as const, mitigation: "Frame as partner revenue" },
  ],
});

const overlap = { trackId: "t1", title: "Forward Deployed Engineer", status: "active", reason: "Same titles" };

describe("new vertical questions (ADR 010)", () => {
  it("asks the overlap choice first, then the weak-fit check, then the planner's questions", () => {
    const qs = planQuestions(
      {
        fit: fit("weak"),
        questions: [
          { id: "flavour", question: "Pre-sales or post-sales?", why: null, widget: select("pre", "post") },
          { id: "overlap", question: "Clashing id", why: null, widget: { ...W, type: "short_text" } },
        ],
      },
      overlap,
    );
    expect(qs.map((q) => q.id)).toEqual([OVERLAP_QID, FIT_QID, "flavour", "overlap-3"]);
    expect(qs[0]!.question).toContain("Forward Deployed Engineer");
    expect(qs[0]!.widget.options?.map((o) => o.value)).toEqual(["widen", "separate"]);
    // The honest take: refs stripped for display, major gaps first.
    expect(qs[1]!.why).toBe("Ran partner integrations, but never sold. Main gaps: Quota, Demos.");
    expect(qs.every((q) => q.status === "open")).toBe(true);
  });

  it("asks no fit question for a partial fit and none about overlap without one", () => {
    expect(planQuestions({ fit: fit("partial"), questions: [] }, null)).toEqual([]);
  });

  it("turns selects without options into text, and caps follow-ups at two", () => {
    const qs = sanitizeVerticalQuestions(
      [
        { id: "a", question: "One?", why: null, widget: { ...W, type: "single_select", options: [] } },
        { id: "b", question: "Two?", why: null, widget: { ...W, type: "short_text" } },
        { id: "c", question: "Three?", why: null, widget: { ...W, type: "short_text" } },
        { id: "d", question: "  ", why: null, widget: { ...W, type: "short_text" } },
      ],
      "followup",
      ["more-b"],
    );
    expect(qs.map((q) => q.id)).toEqual(["more-a", "more-b-4"]);
    expect(qs[0]!.widget.type).toBe("short_text");
    expect(qs.every((q) => q.kind === "followup")).toBe(true);
  });

  it("strips fact refs, including grouped ones", () => {
    expect(stripRefs("Led it [f_a1] and shipped [f_b2, f_c3].")).toBe("Led it and shipped.");
  });
});

const answered = (q: VerticalQuestion, value: unknown): VerticalQuestion => ({
  ...q,
  status: "answered",
  answer: { kind: "value", value },
  answeredAt: "now",
});

describe("the owner's choices", () => {
  const state = (questions: VerticalQuestion[]): Pick<VerticalState, "questions" | "findings"> => ({
    questions,
    findings: { understood: "x", overlap, fit: fit("weak"), market: "", notes: [] },
  });
  const [ov, ft] = planQuestions({ fit: fit("weak"), questions: [] }, overlap);

  it("widens, keeps separate, or lets the drafter read an explanation", () => {
    expect(verticalDecision(state([answered(ov!, "widen")]))).toEqual({ stop: false, mode: "widen", trackId: "t1" });
    expect(verticalDecision(state([answered(ov!, "separate")])).mode).toBe("create");
    expect(verticalDecision(state([{ ...ov!, status: "skipped", answer: { kind: "skip" } }])).mode).toBe("create");
    expect(
      verticalDecision(state([{ ...ov!, status: "answered", answer: { kind: "explain", text: "fold it in" } }])).mode,
    ).toBe("model");
  });

  it("stops only on an explicit no to a weak fit", () => {
    expect(verticalDecision(state([answered(ft!, "stop")])).stop).toBe(true);
    expect(verticalDecision(state([answered(ft!, "continue")])).stop).toBe(false);
    expect(verticalDecision(state([{ ...ft!, status: "skipped", answer: { kind: "skip" } }])).stop).toBe(false);
  });

  it("writes answers as text for the drafter", () => {
    expect(answerText(answered(ov!, "widen"))).toBe("Widen “Forward Deployed Engineer”");
    const money = { ...ov!, widget: { ...W, type: "money_range" as const, currency: "USD" } };
    expect(answerText(answered(money, { min: 60000, max: 90000, currency: "USD" }))).toBe("USD 60,000–90,000 a year");
    expect(answerText({ ...ov!, status: "skipped", answer: { kind: "skip" } })).toBe("(skipped)");
    expect(answerText(ov!)).toBe("(not answered)");
  });

  it("starts thinking", () => {
    const s = emptyVerticalState("  Solutions engineer ", new Date("2026-12-02T10:00:00Z"));
    expect(s.phase).toBe("thinking");
    expect(s.plan).toMatchObject({ status: "running", startedAt: "2026-12-02T10:00:00.000Z" });
  });
});

describe("widening a search", () => {
  const before = {
    titles: ["Forward Deployed Engineer", "Applied AI Engineer"],
    keywords: ["agents"],
    exclude: ["intern"],
    seniorityTerms: ["senior"],
  };

  it("keeps only what's new, ignoring case and spacing", () => {
    expect(
      searchAdditions(before, {
        titles: ["applied  ai engineer", "Solutions Engineer", "Solutions Engineer"],
        keywords: ["Agents", "pre-sales"],
        exclude: ["intern", "sales development"],
        seniorityTerms: [],
      }),
    ).toEqual({
      titles: ["Solutions Engineer"],
      keywords: ["pre-sales"],
      exclude: ["sales development"],
      seniorityTerms: [],
    });
  });

  it("puts new titles first (LinkedIn searches the first three) and never re-adds an exclusion", () => {
    expect(
      widenSearch(before, {
        titles: ["Solutions Engineer", "Intern"],
        keywords: ["intern", "pre-sales"],
        exclude: ["sdr"],
        seniorityTerms: ["staff"],
      }),
    ).toEqual({
      titles: ["Solutions Engineer", "Forward Deployed Engineer", "Applied AI Engineer"],
      keywords: ["agents", "pre-sales"],
      exclude: ["intern", "sdr"],
      seniorityTerms: ["senior", "staff"],
    });
  });
});

describe("what the planner is doing", () => {
  it("describes searches, pages and job counts on both providers, without repeats", () => {
    const lines = describeAgentSteps([
      { type: "note", name: "claude_code", data: {} },
      // Claude Code: tool uses inside the assistant message.
      {
        type: "llm_call",
        name: "claude-opus-5-5",
        data: {
          content: [
            { type: "text", text: "Let me look." },
            { type: "tool_use", name: "WebSearch", input: { query: "solutions engineer remote europe" } },
            {
              type: "tool_use",
              name: "mcp__hh__market_stats",
              input: { titles: ["Solutions Engineer"], keywords: [] },
            },
          ],
        },
      },
      { type: "tool_call", name: "market_stats", data: { input: {} } },
      { type: "tool_result", name: "market_stats", data: { output: { postings30d: 7 } } },
      // API provider: server tool uses.
      {
        type: "llm_call",
        name: "claude-opus-5-5",
        data: {
          content: [{ type: "server_tool_use", name: "web_fetch", input: { url: "https://www.example.com/x" } }],
        },
      },
      {
        type: "llm_call",
        name: "claude-opus-5-5",
        data: { content: [{ type: "server_tool_use", name: "web_fetch", input: { url: "https://example.com/y" } }] },
      },
      { type: "llm_call", name: "m", data: { content: [{ type: "tool_use", name: "submit_result", input: {} }] } },
    ]);
    expect(lines).toEqual([
      "Searching the web for “solutions engineer remote europe”",
      "Counting jobs already found for Solutions Engineer",
      "Found 7 matching jobs so far",
      "Reading example.com",
    ]);
  });
});
