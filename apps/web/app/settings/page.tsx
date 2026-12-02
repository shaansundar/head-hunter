import { AGENT_NAMES, CHANNELS, EFFORTS, env, SETTINGS, type SettingsKey } from "@hh/core";
import { getAllSettings } from "@hh/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { ChannelsEditor, JsonSettingEditor, ModelsEditor } from "./editors";
import { IntegrationsPanel } from "./integrations";

export const dynamic = "force-dynamic";

const RAW_KEYS: SettingsKey[] = [
  "llm",
  "caps",
  "action_windows",
  "breakers",
  "linkedin",
  "scoring",
  "notifications",
  "owner",
  "monid_endpoints",
  "caffeinate",
  "style_notes",
];

export default async function SettingsPage() {
  const s = await getAllSettings();
  return (
    <div className="space-y-4">
      <PageHeader
        title="Settings"
        description="Channel modes, caps, windows, models, budgets, integrations and dry-run."
      />
      <Card>
        <CardHeader>
          <CardTitle>Channels: mode and dry-run</CardTitle>
        </CardHeader>
        <CardContent>
          <ChannelsEditor
            modes={s.channel_modes}
            dryRun={s.dry_run_channels}
            channels={[...CHANNELS]}
            dryRunEnv={env().HH_DRY_RUN}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Models and effort per agent</CardTitle>
          <div className="text-xs text-zinc-500">
            {(env().HH_LLM_PROVIDER ?? s.llm.provider) === "api"
              ? "Agents run on the Anthropic API (API key)."
              : "Agents run on Claude Code with your claude.ai plan."}{" "}
            Switch with <code>pnpm hh llm:provider claude_code|api</code> or the <code>llm</code> setting below.
          </div>
        </CardHeader>
        <CardContent>
          <ModelsEditor value={s.agents} agents={AGENT_NAMES.filter((a) => a !== "toy")} efforts={[...EFFORTS]} />
        </CardContent>
      </Card>
      <IntegrationsPanel />
      <Card>
        <CardHeader>
          <CardTitle>Advanced (JSON, validated)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {RAW_KEYS.filter((k) => k in SETTINGS).map((k) => (
            <div key={k}>
              <div className="mb-1 text-xs font-semibold text-zinc-700">{k}</div>
              <JsonSettingEditor settingKey={k} value={s[k]} />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
