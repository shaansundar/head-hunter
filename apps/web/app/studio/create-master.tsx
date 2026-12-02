"use client";

import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export function CreateMaster() {
  const router = useRouter();
  return (
    <Button
      size="sm"
      className="ml-2"
      data-testid="create-master"
      onClick={async () => {
        const res = await fetch("/api/studio/master", { method: "POST" });
        if (!res.ok) return toast.error(await res.text());
        router.refresh();
      }}
    >
      Create master resume from profile
    </Button>
  );
}
