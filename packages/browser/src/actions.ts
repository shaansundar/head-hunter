import path from "node:path";
import type { Page } from "playwright";
import type { Pacer } from "./pacing";
import { FINAL_SUBMIT, refLocator, STEP_NAV, snapshot } from "./snapshot";

export class FinalSubmitRefusedError extends Error {
  constructor(ref: string) {
    super(
      `Element ${ref} is the final submit. Use submit_application, which goes through the approval and policy gateway.`,
    );
  }
}

function norm(s: string) {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Best option match: exact label, exact value, starts-with, contains (either way). */
export function matchOption(
  options: { label: string; value: string }[],
  wanted: string,
): { label: string; value: string } | null {
  const w = norm(wanted);
  return (
    options.find((o) => norm(o.label) === w) ??
    options.find((o) => norm(o.value) === w) ??
    options.find((o) => norm(o.label).startsWith(w)) ??
    options.find((o) => w.length > 2 && norm(o.label).includes(w)) ??
    options.find((o) => norm(o.label).length > 2 && w.includes(norm(o.label))) ??
    null
  );
}

/** Ref-based, paced actions used by adapters and the Applicant agent (SPEC §10.3). */
export class PageActions {
  constructor(
    readonly page: Page,
    readonly pacer: Pacer,
  ) {}

  private async target(ref: string) {
    const loc = refLocator(this.page, ref);
    if ((await loc.count()) === 0) throw new Error(`no element ${ref} on the page (take a new snapshot)`);
    return loc;
  }

  async fill(ref: string, value: string) {
    const loc = await this.target(ref);
    await this.pacer.approach(this.page, loc);
    const editable = await loc.evaluate((el) => (el as HTMLElement).isContentEditable);
    await loc.click({ timeout: 10_000 }).catch(() => {});
    if (editable) {
      await loc.evaluate((el) => {
        (el as HTMLElement).textContent = "";
      });
    } else await loc.fill("");
    const delay = this.pacer.charDelay();
    if (delay > 0) await loc.pressSequentially(value, { delay });
    else await loc.fill(value);
    await loc.evaluate((el) => el.dispatchEvent(new Event("blur", { bubbles: true })));
    await this.pacer.between(this.page);
    return { ok: true, ref, value };
  }

  async select(ref: string, option: string) {
    const loc = await this.target(ref);
    await this.pacer.approach(this.page, loc);
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    if (tag === "select") {
      const options = await loc.evaluate((el) =>
        Array.from((el as HTMLSelectElement).options).map((o) => ({
          label: (o.textContent ?? "").trim(),
          value: o.value,
        })),
      );
      const hit = matchOption(options, option);
      if (!hit)
        return {
          ok: false,
          ref,
          error: `no option like "${option}"`,
          options: options.slice(0, 40).map((o) => o.label),
        };
      await loc.selectOption({ value: hit.value });
      await this.pacer.between(this.page);
      return { ok: true, ref, selected: hit.label };
    }
    // Custom comboboxes: open, type to filter, pick the option.
    await loc.click();
    await loc.fill?.(option).catch(() => {});
    const opt = this.page
      .getByRole("option", { name: new RegExp(option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") })
      .first();
    if ((await opt.count()) === 0) return { ok: false, ref, error: `no option like "${option}" appeared` };
    await opt.click();
    await this.pacer.between(this.page);
    return { ok: true, ref, selected: option };
  }

  async check(ref: string, checked: boolean) {
    const loc = await this.target(ref);
    await this.pacer.approach(this.page, loc);
    const role = await loc.evaluate((el) => el.getAttribute("role") ?? (el as HTMLInputElement).type);
    if (role === "radio") await loc.check();
    else await loc.setChecked(checked);
    await this.pacer.between(this.page);
    return { ok: true, ref, checked };
  }

  /** Uploads a frozen artifact file and verifies that its name shows up (SPEC §10.3). */
  async upload(ref: string, filePath: string, displayName?: string) {
    const loc = await this.target(ref);
    const name = displayName ?? path.basename(filePath);
    await loc.setInputFiles({
      name,
      mimeType: name.endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
      buffer: await import("node:fs").then((fs) => fs.readFileSync(filePath)),
    });
    await this.pacer.between(this.page);
    const attached = await loc.evaluate((el) => Array.from((el as HTMLInputElement).files ?? []).map((f) => f.name));
    const shown = await this.page
      .getByText(name, { exact: false })
      .first()
      .isVisible()
      .catch(() => false);
    const ok = attached.includes(name) || shown;
    return { ok, ref, file: name, verified: ok ? (shown ? "filename visible" : "attached to input") : "not attached" };
  }

  async click(ref: string) {
    const loc = await this.target(ref);
    const label = await loc.evaluate((el) =>
      `${el.textContent ?? ""} ${(el as HTMLInputElement).value ?? ""}`.replace(/\s+/g, " ").trim(),
    );
    const isButton = await loc.evaluate(
      (el) =>
        el.tagName === "BUTTON" || (el as HTMLInputElement).type === "submit" || el.getAttribute("role") === "button",
    );
    if (isButton && FINAL_SUBMIT.test(label) && !STEP_NAV.test(label)) throw new FinalSubmitRefusedError(ref);
    await this.pacer.approach(this.page, loc);
    await loc.click({ timeout: 15_000 });
    await this.page.waitForLoadState("domcontentloaded").catch(() => {});
    await this.pacer.dwell(this.page);
    return { ok: true, ref };
  }

  /** The final submit click: only called from inside a gateway `perform` (submit_application). */
  async clickFinalSubmit(ref?: string) {
    let target = ref;
    if (!target) {
      const s = await snapshot(this.page);
      const finals = s.elements.filter((e) => e.finalSubmit && !e.disabled);
      if (finals.length !== 1)
        throw new Error(
          finals.length
            ? `ambiguous final submit (${finals.map((f) => f.ref).join(", ")})`
            : "no final submit button found",
        );
      target = finals[0]!.ref;
    }
    const loc = await this.target(target);
    await this.pacer.approach(this.page, loc);
    await Promise.all([this.page.waitForLoadState("domcontentloaded").catch(() => {}), loc.click({ timeout: 15_000 })]);
    await this.page.waitForTimeout(800);
    return { ok: true, ref: target };
  }
}
