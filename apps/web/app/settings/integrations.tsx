import { credentialsIndex, getDb, getSetting } from "@hh/db";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtAgo } from "@/lib/utils";

/** Integration health (metadata only; secrets stay in Keychain). Set up through `pnpm hh` commands. */
export async function IntegrationsPanel() {
  const creds = await getDb().select().from(credentialsIndex);
  // Gmail and the job sites are browser sessions (ADR 006): their status comes from the daily session check.
  const sessions = await getSetting("browser_sessions");
  const known = [
    { name: "anthropic", setup: "only for the api provider: pnpm hh secret:set ANTHROPIC_API_KEY" },
    { name: "gmail", setup: "pnpm hh browser:login gmail" },
    { name: "telegram", setup: "pnpm hh telegram:link" },
    { name: "monid", setup: "pnpm hh monid:setup" },
    { name: "linkedin", setup: "pnpm hh browser:login linkedin" },
    { name: "naukri", setup: "pnpm hh browser:login naukri" },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Integrations</CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5 text-sm">
        {known.map((k) => {
          const c = creds.find((x) => x.name === k.name);
          const s = sessions[k.name];
          const checked = c?.lastVerifiedAt ?? (s?.lastCheckAt ? new Date(s.lastCheckAt) : null);
          return (
            <div key={k.name} className="flex items-center justify-between gap-3">
              <span className="w-24 font-medium">{k.name}</span>
              <span className="flex-1 font-mono text-xs text-zinc-500">
                {s?.account ? `${s.account} · ` : ""}
                {k.setup}
              </span>
              <span className="text-xs text-zinc-500">{checked ? `checked ${fmtAgo(checked)}` : ""}</span>
              <StatusBadge status={c?.status ?? s?.status ?? "not set up"} />
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
