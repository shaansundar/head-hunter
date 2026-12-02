import { ACTION_TYPES, ActionGateway, type ActionType } from "@hh/core";
import { getSetting, PgGatewayStore, setPaused } from "@hh/db";

/**
 * Kill-switch drill (Phase 11): turn the global pause on, prove every outward action type is blocked by the gateway
 * without its side effect running, then restore the previous state. The blocked attempts stay in `action_log`.
 */
export async function killSwitchDrill(gateway = new ActionGateway({ store: new PgGatewayStore() })) {
  const before = await getSetting("global_pause");
  const t0 = Date.now();
  const results: { type: ActionType; status: string; reason?: string; ran: boolean }[] = [];
  await setPaused(true);
  try {
    for (const type of ACTION_TYPES) {
      let ran = false;
      const r = await gateway.execute({
        type,
        idempotencyKey: `drill:${type}:${t0}`,
        target: { kind: "drill", id: type },
        forceDryRun: true,
        perform: async () => {
          ran = true;
          return {};
        },
        simulate: async () => {
          ran = true;
          return {};
        },
      });
      results.push({ type, status: r.status, reason: r.status === "blocked" ? r.reason : undefined, ran });
    }
  } finally {
    await setPaused(before);
  }
  return {
    ok: results.every((r) => r.status === "blocked" && r.reason === "paused" && !r.ran),
    results,
    ms: Date.now() - t0,
    restoredTo: before,
  };
}
