"use client";

import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export function BuildPackageButton({ matchId, label = "Build package" }: { matchId: string; label?: string }) {
  const router = useRouter();
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid="build-package"
      onClick={async () => {
        const res = await fetch(`/api/matches/${matchId}`, {
          method: "POST",
          body: JSON.stringify({ action: "package" }),
        });
        if (!res.ok) {
          toast.error(await res.text());
          return;
        }
        toast.success("Package queued: research, tailoring, audit and answers run in the worker");
        router.refresh();
      }}
    >
      {label}
    </Button>
  );
}
