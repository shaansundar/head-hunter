import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const badgeVariants = cva("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium", {
  variants: {
    tone: {
      neutral: "bg-zinc-100 text-zinc-700",
      good: "bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200",
      warn: "bg-amber-50 text-amber-800 ring-1 ring-inset ring-amber-200",
      bad: "bg-red-50 text-red-700 ring-1 ring-inset ring-red-200",
      info: "bg-sky-50 text-sky-700 ring-1 ring-inset ring-sky-200",
      dark: "bg-zinc-900 text-white",
    },
  },
  defaultVariants: { tone: "neutral" },
});

export function Badge({
  className,
  tone,
  ...p
}: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone }), className)} {...p} />;
}
