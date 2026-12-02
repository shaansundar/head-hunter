import { Badge } from "@/components/ui/badge";

const GOOD = new Set([
  "succeeded",
  "approved",
  "performed",
  "submitted",
  "confirmed",
  "active",
  "eligible",
  "resolved",
  "sent",
  "replied",
  "ok",
  "passed",
  "offer",
  "interviewing",
  "accepted",
]);
const BAD = new Set([
  "failed",
  "refused",
  "rejected",
  "blocked",
  "budget_exceeded",
  "fit_failed",
  "abandoned",
  "filtered_out",
  "ineligible",
  "expired",
  "cancelled",
  "rejected_by_user",
  "failed_uncertain",
  "retired",
]);
const WARN = new Set([
  "suspended",
  "pending",
  "needs_human",
  "max_iterations",
  "no_result",
  "pending_approval",
  "open",
  "notified",
  "unclear",
  "paused",
  "draft",
  "proposed",
  "followup_due",
]);
const INFO = new Set(["running", "in_progress", "queued", "scheduled", "packaging", "package_ready"]);

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = status ?? "unknown";
  const tone = GOOD.has(s) ? "good" : BAD.has(s) ? "bad" : WARN.has(s) ? "warn" : INFO.has(s) ? "info" : "neutral";
  return <Badge tone={tone}>{s.replaceAll("_", " ")}</Badge>;
}
