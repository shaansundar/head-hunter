"use client";

import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input, Select, Textarea } from "@/components/ui/input";
import { saveSettingAction } from "./actions";

async function save(key: string, value: unknown) {
  const r = await saveSettingAction(key, value);
  if (r.ok) toast.success(`Saved ${key}`);
  else toast.error(r.error ?? "Save failed");
  return r.ok;
}

export function ModelsEditor({
  value,
  agents,
  efforts,
}: {
  value: Record<string, { model: string; effort: string }>;
  agents: string[];
  efforts: string[];
}) {
  const [v, setV] = React.useState(value);
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
  return (
    <div>
      <div className="grid grid-cols-[1fr_200px_120px] gap-x-3 gap-y-1.5 text-sm">
        <div className="text-xs text-zinc-500">Agent</div>
        <div className="text-xs text-zinc-500">Model</div>
        <div className="text-xs text-zinc-500">Effort</div>
        {agents.map((a) => (
          <React.Fragment key={a}>
            <div className="py-1">{a}</div>
            <Select
              value={v[a]?.model ?? "claude-opus-5-5"}
              onChange={(e) => setV({ ...v, [a]: { ...(v[a] ?? { effort: "medium" }), model: e.target.value } })}
              data-testid={`model-${a}`}
            >
              {models.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </Select>
            <Select
              value={v[a]?.effort ?? "medium"}
              onChange={(e) =>
                setV({ ...v, [a]: { ...(v[a] ?? { model: "claude-opus-5-5" }), effort: e.target.value } })
              }
              data-testid={`effort-${a}`}
            >
              {efforts.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </Select>
          </React.Fragment>
        ))}
      </div>
      <Button className="mt-3" onClick={() => save("agents", v)} data-testid="save-models">
        Save models
      </Button>
    </div>
  );
}

export function ChannelsEditor({
  modes,
  dryRun,
  channels,
  dryRunEnv,
}: {
  modes: Record<string, string>;
  dryRun: Record<string, boolean>;
  channels: string[];
  dryRunEnv: boolean;
}) {
  const [m, setM] = React.useState(modes);
  const [d, setD] = React.useState(dryRun);
  return (
    <div>
      {dryRunEnv ? (
        <p className="mb-2 text-xs text-sky-700">
          HH_DRY_RUN=true is set in the environment: every channel is dry-run regardless of the switches below.
        </p>
      ) : null}
      <div className="grid grid-cols-[1fr_160px_100px] gap-x-3 gap-y-1.5 text-sm">
        <div className="text-xs text-zinc-500">Channel</div>
        <div className="text-xs text-zinc-500">Mode</div>
        <div className="text-xs text-zinc-500">Dry-run</div>
        {channels.map((c) => (
          <React.Fragment key={c}>
            <div className="py-1">{c}</div>
            <Select value={m[c]} onChange={(e) => setM({ ...m, [c]: e.target.value })}>
              {["off", "draft", "approve", "autopilot"].map((x) => (
                <option key={x} disabled={c === "account_create" && x === "autopilot"}>
                  {x}
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={d[c] !== false} onChange={(e) => setD({ ...d, [c]: e.target.checked })} />
              dry-run
            </label>
          </React.Fragment>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <Button onClick={() => save("channel_modes", m)}>Save modes</Button>
        <Button variant="outline" onClick={() => save("dry_run_channels", d)}>
          Save dry-run switches
        </Button>
      </div>
    </div>
  );
}

/** Generic JSON editor for any settings key (validated by its zod schema on the server). */
export function JsonSettingEditor({ settingKey, value }: { settingKey: string; value: unknown }) {
  const [text, setText] = React.useState(JSON.stringify(value, null, 2));
  return (
    <div>
      <Textarea
        className="h-56 font-mono text-xs"
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
      />
      <Button
        size="sm"
        className="mt-2"
        onClick={async () => {
          try {
            await save(settingKey, JSON.parse(text));
          } catch (e) {
            toast.error(`Invalid JSON: ${(e as Error).message}`);
          }
        }}
      >
        Save {settingKey}
      </Button>
    </div>
  );
}

export function NumberField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
}) {
  return (
    <label className="block text-xs text-zinc-600">
      {label}
      <Input type="number" value={value} onChange={(e) => onChange(Number(e.target.value))} className="mt-0.5" />
    </label>
  );
}
