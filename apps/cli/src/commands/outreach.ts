import type { Command } from "commander";
import { registerDoctorCheck } from "./doctor";

const PURPOSES = {
  emailFinder: "find a person's work email from their name and company domain",
  emailVerifier: "verify an email address is deliverable",
  personMatch: "find a person's profile by name and company",
} as const;

export function registerOutreach(program: Command) {
  program
    .command("monid:setup")
    .description(
      "Discover and pin Monid endpoints (email finder, verifier, person match). Set the workspace budget in the Monid app.",
    )
    .option("--pick <purpose=provider:endpoint...>", "pin a specific endpoint, e.g. emailFinder=hunter:/email-finder")
    .action(async (opts: { pick?: string[] }) => {
      const { createMonid, monidParamParts, priceUsd } = await import("@hh/integrations");
      const fmtPrice = (p: Parameters<typeof priceUsd>[0]) => {
        const usd = priceUsd(p);
        return `${usd === null ? "price n/a" : `$${usd}`} ${p?.type ?? ""}`.trim();
      };
      const { getSetting, setSetting } = await import("@hh/db");
      const m = createMonid();
      console.log(`Monid wallet: $${(await m.balance()).toFixed(2)}`);
      const picks = Object.fromEntries((opts.pick ?? []).map((p) => p.split("=") as [string, string]));
      const cfg = await getSetting("monid");
      for (const [purpose, query] of Object.entries(PURPOSES) as [keyof typeof PURPOSES, string][]) {
        const found = await m.discover(query, 5);
        console.log(`\n${purpose}: "${query}"`);
        found.forEach((e, i) => {
          console.log(`  ${i + 1}. ${e.provider}:${e.endpoint}  ${fmtPrice(e.price)}  ${e.description ?? ""}`);
        });
        const wanted = picks[purpose];
        const chosen = wanted
          ? (found.find((e) => `${e.provider}:${e.endpoint}` === wanted) ?? {
              provider: wanted.split(":")[0]!,
              endpoint: wanted.slice(wanted.indexOf(":") + 1),
            })
          : found[0];
        if (!chosen) {
          console.log("  (nothing found)");
          continue;
        }
        const d = await m.inspect(chosen.provider, chosen.endpoint);
        const params = monidParamParts(d);
        cfg.endpoints[purpose] = {
          provider: d.provider,
          endpoint: d.endpoint,
          price: priceUsd(d.price),
          params,
          defaults: {},
        };
        const inputs = params
          ? Object.entries(params)
              .map(([k, part]) => `${k} (${part})`)
              .join(", ")
          : Object.keys((d.inputSchema as { properties?: object } | null)?.properties ?? {}).join(", ");
        console.log(`  pinned ${d.provider}:${d.endpoint} (${fmtPrice(d.price)}); input: ${inputs || "none listed"}`);
        for (const note of d.price?.notes ?? []) console.log(`    note: ${note}`);
      }
      cfg.pinnedAt = new Date().toISOString();
      await setSetting("monid", cfg);
      const caps = await getSetting("caps");
      console.log(
        `\nSaved. Headhunter caps Monid at $${caps.monid.monthlyUsd}/month and $${caps.monid.perCallUsd}/call. Also set a matching workspace budget in the Monid app (app.monid.ai): Monid has no API for budget controls.`,
      );
    });

  program
    .command("breaker:ack <site>")
    .description("Acknowledge a tripped circuit breaker (e.g. linkedin); actions resume once its pause has elapsed")
    .action(async (site: string) => {
      const { acknowledgeBreaker } = await import("@hh/agents");
      const b = await acknowledgeBreaker(site);
      if (!b) console.log(`no breaker for ${site}`);
      else
        console.log(
          b.tripped ? `${site}: acknowledged; it resumes after ${b.until}.` : `${site}: closed; actions resume now.`,
        );
    });

  registerDoctorCheck(async () => {
    const { createMonid, monidConfigured } = await import("@hh/integrations");
    const { getSetting } = await import("@hh/db");
    if (!monidConfigured()) {
      return [
        {
          name: "Monid",
          ok: false,
          level: "optional" as const,
          detail: "no API key (paid email finding disabled)",
          hint: "pnpm hh secret:set MONID_API_KEY, then pnpm hh monid:setup",
        },
      ];
    }
    const cfg = await getSetting("monid");
    try {
      const bal = await createMonid().balance();
      const pinned = Object.keys(cfg.endpoints);
      return [
        {
          name: "Monid",
          ok: pinned.length > 0 && bal > 0,
          level: "optional" as const,
          detail: `wallet $${bal.toFixed(2)}; pinned: ${pinned.join(", ") || "none"}`,
          hint: "pnpm hh monid:setup",
        },
      ];
    } catch (e) {
      return [
        {
          name: "Monid",
          ok: false,
          level: "optional" as const,
          detail: (e as Error).message,
          hint: "check the MONID_API_KEY",
        },
      ];
    }
  });

  registerDoctorCheck(async () => {
    const { getSetting } = await import("@hh/db");
    const open = Object.entries(await getSetting("breakers")).filter(([, b]) => b.tripped);
    const detail = open.length
      ? open.map(([s, b]) => `${s}: ${b.reason}${b.acknowledged ? "" : " (needs acknowledgement)"}`).join("; ")
      : "all closed";
    return [
      {
        name: "Circuit breakers",
        ok: open.length === 0,
        level: "optional" as const,
        detail,
        hint: "pnpm hh breaker:ack <site>",
      },
    ];
  });
}
