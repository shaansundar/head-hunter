"use client";

import type { QuestionnaireQuestion, WidgetAnswer } from "@hh/core";
import { ArrowUp, Check, CornerDownLeft } from "lucide-react";
import * as React from "react";
import { cn } from "@/lib/utils";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

type Value = unknown;

/** What a question screen needs: the profile questionnaire's questions and a new vertical's (ADR 010) both fit. */
export type ScreenQuestion = Pick<QuestionnaireQuestion, "id" | "question" | "why" | "widget" | "answer"> & {
  sources?: QuestionnaireQuestion["sources"];
};

function initialValue(q: ScreenQuestion): Value {
  const v = q.answer?.kind === "value" ? q.answer.value : undefined;
  if (v !== undefined) return v;
  if (q.widget.type === "multi_select") return [];
  if (q.widget.type === "money_range") return { min: "", max: "", currency: q.widget.currency ?? "INR" };
  return "";
}

/** The answer to send, or undefined when nothing usable is entered yet. */
function settle(q: ScreenQuestion, v: Value): unknown {
  switch (q.widget.type) {
    case "single_select":
      return typeof v === "string" && v ? v : undefined;
    case "multi_select":
      return Array.isArray(v) && v.length ? v : undefined;
    case "number":
    case "scale": {
      const n = typeof v === "number" ? v : Number(String(v).trim());
      return String(v).trim() !== "" && Number.isFinite(n) ? n : undefined;
    }
    case "money_range": {
      const m = v as { min: string; max: string; currency: string };
      const min = m.min === "" ? null : Number(m.min);
      const max = m.max === "" ? null : Number(m.max);
      if (
        (min === null && max === null) ||
        (min !== null && !Number.isFinite(min)) ||
        (max !== null && !Number.isFinite(max))
      )
        return undefined;
      return { min, max, currency: m.currency };
    }
    default:
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
  }
}

export function QuestionScreen({
  q,
  number,
  dir,
  canBack,
  onAnswer,
  onBack,
}: {
  q: ScreenQuestion;
  number: number;
  dir: "forward" | "back";
  canBack: boolean;
  onAnswer: (a: WidgetAnswer) => void;
  onBack: () => void;
}) {
  const [mode, setMode] = React.useState<"answer" | "explain">(q.answer?.kind === "explain" ? "explain" : "answer");
  const [value, setValue] = React.useState<Value>(() => initialValue(q));
  const [text, setText] = React.useState(q.answer?.kind === "explain" ? q.answer.text : "");
  const [hint, setHint] = React.useState<string | null>(null);
  const done = React.useRef(false);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const w = q.widget;
  const options = w.options ?? [];

  const answer = React.useCallback(
    (a: WidgetAnswer) => {
      if (done.current) return;
      done.current = true;
      onAnswer(a);
    },
    [onAnswer],
  );

  const submit = React.useCallback(
    (v: Value = value) => {
      if (mode === "explain") {
        if (!text.trim()) return setHint("Type your answer, or skip.");
        return answer({ kind: "explain", text: text.trim() });
      }
      const s = settle(q, v);
      if (s === undefined) return setHint(w.type === "multi_select" ? "Pick at least one." : "Answer first, or skip.");
      answer({ kind: "value", value: s });
    },
    [answer, mode, q, text, value, w.type],
  );

  const pick = React.useCallback(
    (val: string) => {
      setHint(null);
      if (w.type === "multi_select") {
        setValue((cur: Value) => {
          const arr = Array.isArray(cur) ? (cur as string[]) : [];
          return arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val];
        });
        return;
      }
      setValue(val);
      // A short beat so the choice registers, then on to the next question.
      window.setTimeout(() => submit(val), 180);
    },
    [submit, w.type],
  );

  // Keyboard: letters pick options, digits pick a scale point, Enter continues.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
      if (e.key === "Enter") {
        if (el.tagName === "BUTTON" || typing) return; // buttons click; inputs handle their own Enter
        e.preventDefault();
        submit();
        return;
      }
      if (typing || mode === "explain") return;
      if ((w.type === "single_select" || w.type === "multi_select") && /^[a-z]$/i.test(e.key)) {
        const o = options[LETTERS.indexOf(e.key.toUpperCase())];
        if (o) {
          e.preventDefault();
          pick(o.value);
        }
      }
      if (w.type === "scale" && /^[1-5]$/.test(e.key)) {
        e.preventDefault();
        pick(e.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, options, pick, submit, w.type]);

  React.useEffect(() => {
    const first = rootRef.current?.querySelector<HTMLElement>("[data-autofocus]");
    (first ?? rootRef.current)?.focus({ preventScroll: true });
  }, [mode]);

  const enterSubmits = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };
  const inputCls =
    "w-full border-0 border-b-2 border-zinc-300 bg-transparent px-0 py-2 text-2xl outline-none placeholder:text-zinc-300 focus:border-zinc-900";

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-dir={dir}
      data-testid="q-question"
      data-question-id={q.id}
      className="q-screen w-full outline-none"
    >
      <div className="flex gap-3">
        <div className="flex h-8 shrink-0 items-center gap-1 self-start text-sm font-medium text-zinc-500">
          {number} <span aria-hidden>→</span>
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-2xl leading-snug font-medium text-zinc-900">{q.question}</h2>
          {q.why ? <p className="mt-1.5 text-base text-zinc-500">{q.why}</p> : null}
          {q.sources && (q.sources.resume || q.sources.linkedin) ? (
            <div className="mt-3 flex flex-wrap gap-2 text-sm" data-testid="q-sources">
              {q.sources.resume ? (
                <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-zinc-600">
                  Resume: <span className="text-zinc-900">{q.sources.resume}</span>
                </span>
              ) : null}
              {q.sources.linkedin ? (
                <span className="rounded-full bg-sky-50 px-2.5 py-0.5 text-sky-700">
                  LinkedIn: <span className="text-sky-950">{q.sources.linkedin}</span>
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="mt-7">
            {mode === "explain" ? (
              <textarea
                data-autofocus
                data-testid="q-explain-input"
                value={text}
                rows={3}
                onChange={(e) => {
                  setText(e.target.value);
                  setHint(null);
                }}
                onKeyDown={enterSubmits}
                placeholder="Type your answer…"
                className={cn(inputCls, "resize-none text-xl")}
              />
            ) : w.type === "single_select" || w.type === "multi_select" ? (
              <div className="flex max-w-md flex-col gap-2" role={w.type === "single_select" ? "radiogroup" : "group"}>
                {options.map((o, i) => {
                  const on = Array.isArray(value) ? (value as string[]).includes(o.value) : value === o.value;
                  return (
                    <button
                      key={o.value}
                      type="button"
                      data-testid="q-option"
                      aria-pressed={on}
                      onClick={() => pick(o.value)}
                      className={cn(
                        "q-option flex items-center gap-3 rounded-md border px-3 py-2 text-left text-lg",
                        on ? "border-zinc-900 bg-zinc-100" : "border-zinc-300 bg-white",
                      )}
                    >
                      <kbd className={cn("shrink-0", on && "border-zinc-900")}>{LETTERS[i]}</kbd>
                      <span className="flex-1">{o.label}</span>
                      {on ? <Check size={18} className="text-zinc-900" /> : null}
                    </button>
                  );
                })}
                {w.type === "multi_select" ? <p className="text-sm text-zinc-500">Choose as many as you like</p> : null}
              </div>
            ) : w.type === "scale" ? (
              <div className="flex gap-2">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    data-testid="q-option"
                    onClick={() => pick(String(n))}
                    className={cn(
                      "q-option h-12 w-12 rounded-md border text-lg",
                      String(value) === String(n) ? "border-zinc-900 bg-zinc-100" : "border-zinc-300 bg-white",
                    )}
                  >
                    {n}
                  </button>
                ))}
              </div>
            ) : w.type === "money_range" ? (
              <div className="flex max-w-lg items-end gap-3">
                {(["min", "max"] as const).map((k) => (
                  <label key={k} className="flex-1 text-sm text-zinc-500">
                    {k === "min" ? "From" : "To"} ({(value as { currency: string }).currency})
                    <input
                      data-autofocus={k === "min" ? true : undefined}
                      inputMode="decimal"
                      value={(value as Record<string, string>)[k]}
                      onChange={(e) => setValue({ ...(value as object), [k]: e.target.value })}
                      onKeyDown={enterSubmits}
                      className={inputCls}
                    />
                  </label>
                ))}
              </div>
            ) : w.type === "long_text" ? (
              <textarea
                data-autofocus
                data-testid="q-input"
                value={String(value ?? "")}
                rows={3}
                onChange={(e) => {
                  setValue(e.target.value);
                  setHint(null);
                }}
                onKeyDown={enterSubmits}
                placeholder={w.placeholder ?? "Type your answer…"}
                className={cn(inputCls, "resize-none text-xl")}
              />
            ) : (
              <div className="flex max-w-lg items-end gap-2">
                <input
                  data-autofocus
                  data-testid="q-input"
                  type={w.type === "date" ? "month" : "text"}
                  inputMode={w.type === "number" ? "decimal" : undefined}
                  value={String(value ?? "")}
                  onChange={(e) => {
                    setValue(e.target.value);
                    setHint(null);
                  }}
                  onKeyDown={enterSubmits}
                  placeholder={w.placeholder ?? (w.type === "number" ? "0" : "Type your answer…")}
                  className={inputCls}
                />
                {w.unit ? <span className="pb-2.5 text-lg text-zinc-500">{w.unit}</span> : null}
              </div>
            )}
          </div>

          <div className="mt-7 flex flex-wrap items-center gap-3">
            {w.type !== "single_select" || mode === "explain" ? (
              <button
                type="button"
                data-testid="q-ok"
                onClick={() => submit()}
                className="flex items-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white"
              >
                OK <Check size={16} />
              </button>
            ) : null}
            {w.type !== "single_select" || mode === "explain" ? (
              <span className="flex items-center gap-1 text-sm text-zinc-500">
                press <kbd>Enter</kbd>
                <CornerDownLeft size={12} />
              </span>
            ) : (
              <span className="text-sm text-zinc-500">
                press <kbd>A</kbd>, <kbd>B</kbd>… to choose
              </span>
            )}
            <span className="flex-1" />
            <button
              type="button"
              data-testid="q-explain"
              onClick={() => {
                setMode(mode === "explain" ? "answer" : "explain");
                setHint(null);
              }}
              className="text-sm text-zinc-600 underline-offset-2 hover:underline"
            >
              {mode === "explain" ? "Use the options" : "I'd rather explain"}
            </button>
            <button
              type="button"
              data-testid="q-skip"
              onClick={() => answer({ kind: "skip" })}
              className="text-sm text-zinc-600 underline-offset-2 hover:underline"
            >
              Skip
            </button>
          </div>
          {hint ? (
            <p className="mt-3 text-sm text-amber-700" role="status">
              {hint}
            </p>
          ) : null}
          {canBack ? (
            <button
              type="button"
              data-testid="q-back"
              onClick={onBack}
              className="mt-10 flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800"
            >
              <ArrowUp size={14} /> Previous question
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
