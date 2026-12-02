"use client";

import type { Widget, WidgetAnswer } from "@hh/core";
import { ArrowDown, ArrowUp } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Renders an `ask_user` widget spec (SPEC §7.2). Always offers skip and "I'd rather explain". */
export function WidgetInput({
  widget,
  onSubmit,
  disabled,
}: {
  widget: Widget;
  onSubmit: (a: WidgetAnswer) => void | Promise<void>;
  disabled?: boolean;
}) {
  const [explain, setExplain] = React.useState(false);
  const [text, setText] = React.useState("");
  const [value, setValue] = React.useState<unknown>(() => initial(widget));
  const submit = (a: WidgetAnswer) => void onSubmit(a);

  if (explain) {
    return (
      <div className="space-y-2">
        <Textarea
          autoFocus
          placeholder="Explain in your own words…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          data-testid="explain-text"
        />
        <div className="flex gap-2">
          <Button disabled={disabled || !text.trim()} onClick={() => submit({ kind: "explain", text })}>
            Send
          </Button>
          <Button variant="ghost" onClick={() => setExplain(false)}>
            Back
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid={`widget-${widget.type}`}>
      <Body widget={widget} value={value} setValue={setValue} />
      <div className="flex items-center gap-2">
        <Button
          disabled={disabled || !isFilled(widget, value)}
          onClick={() => submit({ kind: "value", value })}
          data-testid="widget-submit"
        >
          Answer
        </Button>
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setExplain(true)}>
          I'd rather explain
        </Button>
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => submit({ kind: "skip" })}>
          Skip
        </Button>
      </div>
    </div>
  );
}

function initial(w: Widget): unknown {
  switch (w.type) {
    case "multi_select":
      return [];
    case "rank":
      return [...w.items];
    case "money_range":
      return { min: "", max: "", currency: w.currency };
    case "confirm_fact":
      return { confirmed: true, correction: "" };
    default:
      return "";
  }
}

function isFilled(w: Widget, v: unknown): boolean {
  switch (w.type) {
    case "multi_select":
      return Array.isArray(v) && v.length >= (w.min ?? 1);
    case "rank":
    case "confirm_fact":
      return true;
    case "money_range": {
      const m = v as { min: string; max: string };
      return m.min !== "" || m.max !== "";
    }
    default:
      return v !== "" && v !== null && v !== undefined;
  }
}

function Body({ widget: w, value, setValue }: { widget: Widget; value: unknown; setValue: (v: unknown) => void }) {
  switch (w.type) {
    case "single_select":
      return (
        <div className="flex flex-wrap gap-1.5">
          {w.options.map((o) => (
            <button
              key={o.value}
              onClick={() => setValue(o.value)}
              className={cn(
                "rounded-md border px-2.5 py-1 text-sm",
                value === o.value
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-300 bg-white hover:bg-zinc-50",
              )}
            >
              {o.label}
            </button>
          ))}
        </div>
      );
    case "multi_select": {
      const arr = (value as string[]) ?? [];
      return (
        <div className="flex flex-wrap gap-1.5">
          {w.options.map((o) => {
            const on = arr.includes(o.value);
            return (
              <button
                key={o.value}
                onClick={() => setValue(on ? arr.filter((x) => x !== o.value) : [...arr, o.value])}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-sm",
                  on ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300 bg-white hover:bg-zinc-50",
                )}
              >
                {o.label}
              </button>
            );
          })}
        </div>
      );
    }
    case "scale":
      return (
        <div className="flex items-center gap-2 text-xs text-zinc-500">
          {w.minLabel ? <span>{w.minLabel}</span> : null}
          {Array.from({ length: (w.max ?? 5) - (w.min ?? 1) + 1 }, (_, i) => (w.min ?? 1) + i).map((n) => (
            <button
              key={n}
              onClick={() => setValue(n)}
              className={cn(
                "h-8 w-8 rounded-md border text-sm",
                value === n ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300 bg-white text-zinc-800",
              )}
            >
              {n}
            </button>
          ))}
          {w.maxLabel ? <span>{w.maxLabel}</span> : null}
        </div>
      );
    case "short_text":
      return (
        <Input
          value={String(value)}
          placeholder={w.placeholder}
          onChange={(e) => setValue(e.target.value)}
          data-testid="widget-text"
        />
      );
    case "long_text":
      return (
        <Textarea
          value={String(value)}
          placeholder={w.placeholder}
          onChange={(e) => setValue(e.target.value)}
          data-testid="widget-text"
        />
      );
    case "number":
      return (
        <div className="flex items-center gap-2">
          <Input
            type="number"
            className="w-40"
            value={String(value)}
            min={w.min}
            max={w.max}
            onChange={(e) => setValue(e.target.value === "" ? "" : Number(e.target.value))}
            data-testid="widget-number"
          />
          {w.unit ? <span className="text-sm text-zinc-500">{w.unit}</span> : null}
        </div>
      );
    case "money_range": {
      const m = value as { min: string | number; max: string | number; currency: string };
      return (
        <div className="flex items-center gap-2 text-sm">
          <Input
            type="number"
            className="w-36"
            placeholder="min"
            value={String(m.min)}
            onChange={(e) => setValue({ ...m, min: e.target.value === "" ? "" : Number(e.target.value) })}
          />
          <span>to</span>
          <Input
            type="number"
            className="w-36"
            placeholder="max"
            value={String(m.max)}
            onChange={(e) => setValue({ ...m, max: e.target.value === "" ? "" : Number(e.target.value) })}
          />
          <span className="text-zinc-500">{w.currency}</span>
        </div>
      );
    }
    case "date":
      return <Input type="date" className="w-48" value={String(value)} onChange={(e) => setValue(e.target.value)} />;
    case "rank": {
      const items = value as string[];
      const move = (i: number, d: number) => {
        const next = [...items];
        const [x] = next.splice(i, 1);
        next.splice(i + d, 0, x!);
        setValue(next);
      };
      return (
        <ol className="space-y-1">
          {items.map((it, i) => (
            <li key={it} className="flex items-center gap-2 rounded border border-zinc-200 bg-white px-2 py-1 text-sm">
              <span className="w-4 text-zinc-400">{i + 1}</span>
              <span className="flex-1">{it}</span>
              <button disabled={i === 0} onClick={() => move(i, -1)} className="text-zinc-500 disabled:opacity-30">
                <ArrowUp size={14} />
              </button>
              <button
                disabled={i === items.length - 1}
                onClick={() => move(i, 1)}
                className="text-zinc-500 disabled:opacity-30"
              >
                <ArrowDown size={14} />
              </button>
            </li>
          ))}
        </ol>
      );
    }
    case "confirm_fact": {
      const c = value as { confirmed: boolean; correction: string };
      return (
        <div className="space-y-2 text-sm">
          <div className="rounded border border-zinc-200 bg-zinc-50 px-2 py-1.5">
            {w.summary} <span className="font-mono text-xs text-zinc-400">{w.factRef}</span>
          </div>
          <div className="flex gap-3">
            <label className="flex items-center gap-1">
              <input type="radio" checked={c.confirmed} onChange={() => setValue({ ...c, confirmed: true })} /> Correct
            </label>
            <label className="flex items-center gap-1">
              <input type="radio" checked={!c.confirmed} onChange={() => setValue({ ...c, confirmed: false })} /> Needs
              a fix
            </label>
          </div>
          {!c.confirmed ? (
            <Textarea
              placeholder="What should it say?"
              value={c.correction}
              onChange={(e) => setValue({ ...c, correction: e.target.value })}
            />
          ) : null}
        </div>
      );
    }
  }
}
