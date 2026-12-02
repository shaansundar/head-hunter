"use client";

import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/companies", { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) {
    toast.error(await res.text());
    return null;
  }
  return (await res.json()) as Record<string, unknown>;
}

export function AddCompany() {
  const router = useRouter();
  const [name, setName] = React.useState("");
  const [domain, setDomain] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const r = await post({ action: "add", name, domain: domain || undefined });
        setBusy(false);
        if (r) {
          const ats = r.ats as { atsType: string; atsSlug: string } | null;
          toast.success(ats ? `Watching ${name} (${ats.atsType}: ${ats.atsSlug})` : `Watching ${name} (no ATS found)`);
          setName("");
          setDomain("");
          router.refresh();
        }
      }}
    >
      <Input placeholder="Company name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
      <Input
        placeholder="domain.com (optional)"
        value={domain}
        onChange={(e) => setDomain(e.target.value)}
        className="w-56"
      />
      <Button type="submit" disabled={!name || busy}>
        {busy ? "Resolving ATS…" : "Watch company"}
      </Button>
    </form>
  );
}

export function CompanyActions({
  id,
  watch,
  blocklisted,
  priority,
  hasAts,
}: {
  id: string;
  watch: boolean;
  blocklisted: boolean;
  priority: number;
  hasAts: boolean;
}) {
  const router = useRouter();
  const act = async (body: Record<string, unknown>, ok: string) => {
    if (await post({ id, ...body })) {
      toast.success(ok);
      router.refresh();
    }
  };
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <label className="flex items-center gap-1">
        <input
          type="checkbox"
          checked={watch}
          onChange={(e) =>
            act({ action: "update", watch: e.target.checked }, e.target.checked ? "Watching" : "Unwatched")
          }
        />{" "}
        watch
      </label>
      <Select
        className="h-7 w-14"
        value={priority}
        onChange={(e) => act({ action: "update", priority: Number(e.target.value) }, "Priority set")}
      >
        {[0, 1, 2, 3, 4, 5].map((n) => (
          <option key={n}>{n}</option>
        ))}
      </Select>
      <label className="flex items-center gap-1">
        <input
          type="checkbox"
          checked={blocklisted}
          onChange={(e) =>
            act(
              { action: "update", blocklisted: e.target.checked },
              e.target.checked ? "Blocklisted" : "Removed from blocklist",
            )
          }
        />{" "}
        block
      </label>
      <Button size="sm" variant="ghost" onClick={() => act({ action: "resolve" }, "ATS resolved")}>
        Resolve ATS
      </Button>
      {hasAts ? (
        <Button size="sm" variant="ghost" onClick={() => act({ action: "sweep" }, "Sweep queued")}>
          Sweep
        </Button>
      ) : null}
    </div>
  );
}
