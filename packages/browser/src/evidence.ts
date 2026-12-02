import { storeArtifact } from "@hh/db";
import type { Page } from "playwright";

/** Screenshot evidence (SPEC §17): viewport by default, full page on failure; stored as an artifact. */
export async function captureEvidence(
  page: Page,
  opts: { label: string; fullPage?: boolean; meta?: Record<string, unknown> },
): Promise<string | null> {
  try {
    const png = await page.screenshot({ fullPage: opts.fullPage ?? false, type: "png" });
    const a = await storeArtifact(png, {
      kind: "evidence_png",
      mime: "image/png",
      meta: { label: opts.label, url: page.url(), at: new Date().toISOString(), ...(opts.meta ?? {}) },
    });
    return a.id;
  } catch {
    return null;
  }
}

/** The form values as they will be (or were) submitted, for the record. */
export async function formValues(page: Page): Promise<Record<string, string | string[] | boolean>> {
  return page
    .evaluate(() => {
      const out: Record<string, string | string[] | boolean> = {};
      for (const el of Array.from(document.querySelectorAll("input, textarea, select"))) {
        const i = el as HTMLInputElement;
        const key = i.name || i.id;
        if (!key || i.type === "hidden" || i.type === "password") continue;
        if (i.type === "checkbox" || i.type === "radio") {
          if (i.checked)
            out[key] =
              i.type === "checkbox" && out[key]
                ? [...([] as string[]).concat(out[key] as string), i.value]
                : i.value || true;
        } else if (i.type === "file") out[key] = Array.from(i.files ?? []).map((f) => f.name);
        else if (el.tagName === "SELECT")
          out[key] = (el as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? "";
        else if (i.value) out[key] = i.value;
      }
      return out;
    })
    .catch(() => ({}));
}
