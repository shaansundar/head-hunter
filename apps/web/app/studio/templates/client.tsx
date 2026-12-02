"use client";

import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function DesignUpload() {
  const ref = React.useRef<HTMLInputElement>(null);
  const [name, setName] = React.useState("my-design");
  const [busy, setBusy] = React.useState(false);
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="text-zinc-600">Recreate your designed resume (PDF):</span>
      <Input className="w-44" value={name} onChange={(e) => setName(e.target.value)} />
      <input
        ref={ref}
        type="file"
        accept=".pdf"
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          setBusy(true);
          const fd = new FormData();
          fd.append("file", f);
          fd.append("name", name);
          const res = await fetch("/api/studio/templates", { method: "POST", body: fd });
          setBusy(false);
          if (res.ok) toast.success("The Template Designer is working on it (up to 6 compile iterations).");
          else toast.error(await res.text());
          e.target.value = "";
        }}
      />
      <Button disabled={busy} onClick={() => ref.current?.click()}>
        {busy ? "Uploading…" : "Upload design PDF"}
      </Button>
    </div>
  );
}

export function DecideTemplate({ name }: { name: string }) {
  const router = useRouter();
  const decide = async (approve: boolean) => {
    const res = await fetch("/api/studio/templates", { method: "POST", body: JSON.stringify({ name, approve }) });
    if (!res.ok) return toast.error(await res.text());
    toast.success(approve ? "Template approved" : "Template rejected");
    router.refresh();
  };
  return (
    <div className="flex gap-2">
      <Button size="sm" variant="success" onClick={() => decide(true)}>
        Approve
      </Button>
      <Button size="sm" variant="ghost" onClick={() => decide(false)}>
        Reject
      </Button>
    </div>
  );
}
