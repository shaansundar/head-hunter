"use client";

import * as React from "react";
import { toast } from "sonner";
import { saveLocationPolicy, saveLogistics } from "@/app/profile/actions";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";

export function LocationPolicyEditor({ yaml }: { yaml: string }) {
  const [text, setText] = React.useState(yaml);
  return (
    <div>
      <Textarea
        className="h-72 font-mono text-xs"
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
        data-testid="location-policy"
      />
      <Button
        className="mt-2"
        onClick={async () => {
          const r = await saveLocationPolicy(text);
          if (r.ok) toast.success("Location policy saved");
          else toast.error(r.error);
        }}
      >
        Save location policy
      </Button>
    </div>
  );
}

export function LogisticsRow({
  k,
  value,
  note,
  source,
  verified,
}: {
  k: string;
  value: unknown;
  /** Conditions the owner gave with the answer (e.g. a lower figure for some roles). */
  note?: string | null;
  source?: string;
  verified?: boolean;
}) {
  const [v, setV] = React.useState(
    value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value),
  );
  const [dirty, setDirty] = React.useState(false);
  return (
    <div className="grid grid-cols-[200px_1fr_90px_80px] items-center gap-2 py-1 text-sm">
      <span className="font-mono text-xs text-zinc-600">{k}</span>
      <Input
        value={v}
        onChange={(e) => {
          setV(e.target.value);
          setDirty(true);
        }}
      />
      <span className="text-xs text-zinc-400">{source ? `${source}${verified ? " ✓" : ""}` : "missing"}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={!dirty}
        onClick={async () => {
          const r = await saveLogistics(k, v);
          if (r.ok) {
            toast.success(`Saved ${k}`);
            setDirty(false);
          } else toast.error(r.error);
        }}
      >
        Save
      </Button>
      {note ? <p className="col-start-2 col-end-5 -mt-0.5 text-xs text-zinc-500">{note}</p> : null}
    </div>
  );
}

export function QuestionBankForm() {
  const [q, setQ] = React.useState("");
  const [a, setA] = React.useState("");
  return (
    <form
      className="flex items-end gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await fetch("/api/question-bank", {
          method: "POST",
          body: JSON.stringify({ question: q, answer: a }),
        });
        if (res.ok) {
          toast.success("Saved to the question bank");
          setQ("");
          setA("");
          location.reload();
        } else toast.error(await res.text());
      }}
    >
      <Input placeholder="Question (as forms ask it)" value={q} onChange={(e) => setQ(e.target.value)} />
      <Input placeholder="Answer" value={a} onChange={(e) => setA(e.target.value)} />
      <Button type="submit" disabled={!q || !a}>
        Add
      </Button>
    </form>
  );
}
