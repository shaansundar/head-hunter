"use client";

import { useRouter } from "next/navigation";

export function MarkAllRead() {
  const router = useRouter();
  return (
    <button
      className="text-xs text-zinc-500 underline"
      onClick={async () => {
        await fetch("/api/notifications", { method: "POST", body: JSON.stringify({ all: true }) });
        router.refresh();
      }}
    >
      Mark all read
    </button>
  );
}
