import { previewRmd } from "@hh/resume";
import { z } from "zod";

export const runtime = "nodejs";

/** Server-side SVG preview (no auto-fit): the live layout plus fit checks. */
export async function POST(req: Request) {
  const body = z
    .object({ rmd: z.string().max(200_000), template: z.string().optional(), kind: z.string().optional() })
    .parse(await req.json());
  const r = await previewRmd(body.rmd, body.template, body.kind);
  return Response.json({ ok: r.ok, svgs: r.svgs, fit: r.fit, issues: r.issues, error: r.error, ms: r.ms });
}
