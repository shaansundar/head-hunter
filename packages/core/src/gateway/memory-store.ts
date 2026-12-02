import { CHANNELS } from "../channels";
import { defaultSettings } from "../settings";
import type { ActionLogRow, ApprovalRecord, CountQuery, GatewayPolicy, GatewayStore } from "./types";

/** In-memory GatewayStore for unit tests and dry simulations. */
export class MemoryGatewayStore implements GatewayStore {
  rows: ActionLogRow[] = [];
  approvals = new Map<string, ApprovalRecord>();
  policy: GatewayPolicy;

  constructor(policy?: Partial<GatewayPolicy>) {
    const s = defaultSettings();
    this.policy = {
      globalPause: s.global_pause,
      channelModes: s.channel_modes,
      dryRunEnv: false,
      dryRunChannels: Object.fromEntries(CHANNELS.map((c) => [c, false])) as GatewayPolicy["dryRunChannels"],
      caps: s.caps,
      windows: Object.fromEntries(CHANNELS.map((c) => [c, { startHour: 0, endHour: 24 }])) as GatewayPolicy["windows"],
      breakers: s.breakers,
      ...policy,
    };
  }

  async loadPolicy() {
    return structuredClone(this.policy);
  }
  async getApproval(id: string) {
    return this.approvals.get(id) ?? null;
  }
  private match(r: ActionLogRow, q: Omit<CountQuery, "since"> & { since?: Date }) {
    return (
      q.types.includes(r.actionType) &&
      r.status === "performed" &&
      r.dryRun === q.dryRun &&
      (!q.since || r.at.getTime() >= q.since.getTime()) &&
      (!q.companyId || r.meta.companyId === q.companyId) &&
      (!q.recipientDomain || r.meta.recipientDomain === q.recipientDomain) &&
      (!q.threadId || r.meta.threadId === q.threadId)
    );
  }
  async countActions(q: CountQuery) {
    return this.rows.filter((r) => this.match(r, q)).length;
  }
  async sumCost(q: CountQuery) {
    return this.rows.filter((r) => this.match(r, q)).reduce((s, r) => s + r.costUsd, 0);
  }
  async lastActionAt(q: Omit<CountQuery, "since">) {
    const hits = this.rows.filter((r) => this.match(r, q)).map((r) => r.at.getTime());
    return hits.length ? new Date(Math.max(...hits)) : null;
  }
  async findByKey(key: string) {
    return this.rows.find((r) => r.idempotencyKey === key) ?? null;
  }
  async claim(row: ActionLogRow) {
    if (row.idempotencyKey && this.rows.some((r) => r.idempotencyKey === row.idempotencyKey)) return null;
    this.rows.push(row);
    return row;
  }
  async update(id: string, patch: Partial<ActionLogRow>) {
    const r = this.rows.find((x) => x.id === id);
    if (r) Object.assign(r, patch);
  }
  async insert(row: ActionLogRow) {
    this.rows.push(row);
  }
}
