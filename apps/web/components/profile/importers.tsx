"use client";

import { Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function ResumeUpload() {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const ref = React.useRef<HTMLInputElement>(null);
  return (
    <div className="flex items-center gap-2">
      <input
        ref={ref}
        type="file"
        accept=".pdf,.docx,.txt,.md"
        className="hidden"
        data-testid="resume-file"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          setBusy(true);
          const fd = new FormData();
          fd.append("file", file);
          const res = await fetch("/api/profile/upload", { method: "POST", body: fd });
          setBusy(false);
          if (res.ok) {
            toast.success("Uploaded. The Profile Builder is extracting facts…");
            router.refresh();
          } else toast.error(await res.text());
          e.target.value = "";
        }}
      />
      <Button disabled={busy} onClick={() => ref.current?.click()}>
        <Upload size={14} /> {busy ? "Uploading…" : "Upload resume (PDF/DOCX)"}
      </Button>
    </div>
  );
}

export function GithubImport() {
  const router = useRouter();
  const [u, setU] = React.useState("");
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await fetch("/api/profile/github", { method: "POST", body: JSON.stringify({ username: u }) });
        if (res.ok) {
          toast.success("GitHub import queued");
          router.refresh();
        } else toast.error(await res.text());
      }}
    >
      <Input placeholder="GitHub username" value={u} onChange={(e) => setU(e.target.value)} className="w-48" />
      <Button type="submit" variant="outline" disabled={!u}>
        Import GitHub
      </Button>
    </form>
  );
}

/** Starts the profile questionnaire again (ADR 007): resume first, LinkedIn re-read, only unclear things asked. */
export function RerunQuestionnaire() {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  return (
    <Button
      disabled={busy}
      data-testid="rerun-questionnaire"
      onClick={async () => {
        setBusy(true);
        const r = await fetch("/api/questionnaire", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", fresh: true }),
        });
        if (r.ok) router.push("/profile");
        else {
          toast.error(await r.text());
          setBusy(false);
        }
      }}
    >
      {busy ? "Starting…" : "Run the questionnaire again"}
    </Button>
  );
}
