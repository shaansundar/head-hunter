import { cn } from "@/lib/utils";

export function JsonView({ value, className, summary }: { value: unknown; className?: string; summary?: string }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const body = (
    <pre
      className={cn(
        "max-h-96 overflow-auto rounded bg-zinc-50 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-700",
        className,
      )}
    >
      {text}
    </pre>
  );
  if (!summary) return body;
  return (
    <details className="group">
      <summary className="cursor-pointer text-xs text-zinc-500 select-none hover:text-zinc-800">{summary}</summary>
      <div className="mt-1">{body}</div>
    </details>
  );
}
