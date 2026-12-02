import { subscribe } from "@hh/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** SSE stream fed by Postgres LISTEN/NOTIFY (channel hh_events). */
export async function GET(req: Request) {
  const encoder = new TextEncoder();
  let unsubscribe: (() => Promise<void>) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {}
      };
      send({ type: "hello" });
      unsubscribe = await subscribe(send);
      ping = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {}
      }, 20_000);
      req.signal.addEventListener("abort", () => {
        clearInterval(ping);
        void unsubscribe?.();
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      clearInterval(ping);
      void unsubscribe?.();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
