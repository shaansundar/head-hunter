import type { Locator, Page } from "playwright";

export interface SnapshotElement {
  ref: string;
  role: string;
  tag: string;
  type: string | null;
  name: string | null;
  label: string;
  required: boolean;
  value: string | null;
  checked: boolean | null;
  options: string[] | null;
  disabled: boolean;
  invalid: boolean;
  error: string | null;
  hidden: boolean;
  /** A final "submit application" control: only `submit_application` may click it. */
  finalSubmit: boolean;
  group: string | null;
}

export interface PageSnapshot {
  url: string;
  title: string;
  headings: string[];
  errors: string[];
  elements: SnapshotElement[];
}

/** Final-submit wording vs step navigation. */
export const FINAL_SUBMIT =
  /^\s*(submit|send)\b|submit (my |your )?application|send (my |your )?application|complete (my |your )?application|finish application|^\s*apply( now| for this job)?\s*$/i;
export const STEP_NAV =
  /\b(next|continue|save and continue|save & continue|review|back|previous|add another|upload|sign in|log ?in|create account|verify|verification|code|otp|search|filter|subscribe|cancel)\b/i;

/**
 * Accessibility-style snapshot with stable refs (SPEC §10.3, §17): interactive elements get a `data-hh-ref`
 * attribute that survives re-snapshots, so the agent can act on `e12` reliably.
 */
export async function snapshot(page: Page): Promise<PageSnapshot> {
  return page.evaluate(
    ({ finalSrc, navSrc }) => {
      const FINAL = new RegExp(finalSrc, "i");
      const NAV = new RegExp(navSrc, "i");
      const w = window as unknown as { __hhRefSeq?: number };
      w.__hhRefSeq ??= 0;
      const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
      const visible = (el: Element) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        const cs = getComputedStyle(el as HTMLElement);
        return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
      };
      const labelFor = (el: HTMLElement): string => {
        const aria = el.getAttribute("aria-label");
        if (aria) return aria.trim();
        const by = el.getAttribute("aria-labelledby");
        if (by) {
          const t = by
            .split(/\s+/)
            .map((id) => text(document.getElementById(id)))
            .join(" ")
            .trim();
          if (t) return t;
        }
        if (el.id) {
          const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (l) return text(l);
        }
        const wrap = el.closest("label");
        if (wrap) return text(wrap);
        // Grouped questions: the nearest fieldset legend or question container label.
        const field = el.closest(
          "fieldset, [role=group], [role=radiogroup], .field, .application-question, .form-group, li",
        );
        const legend = field?.querySelector("legend, .application-label, label, .label, .question");
        if (legend && !legend.contains(el)) return text(legend);
        const tag = el.tagName.toLowerCase();
        if (tag === "button" || el.getAttribute("role") === "button")
          return text(el) || (el as HTMLInputElement).value || "";
        if (tag === "input" && ["submit", "button"].includes((el as HTMLInputElement).type))
          return (el as HTMLInputElement).value;
        if (tag === "a") return text(el);
        return el.getAttribute("placeholder") ?? el.getAttribute("title") ?? el.getAttribute("name") ?? "";
      };
      const roleOf = (el: HTMLElement): string => {
        const r = el.getAttribute("role");
        if (r) return r;
        const tag = el.tagName.toLowerCase();
        if (tag === "select") return "combobox";
        if (tag === "textarea") return "textbox";
        if (tag === "button") return "button";
        if (tag === "a") return "link";
        if (tag === "input") {
          const t = (el as HTMLInputElement).type;
          if (t === "checkbox") return "checkbox";
          if (t === "radio") return "radio";
          if (t === "file") return "file";
          if (["submit", "button", "reset"].includes(t)) return "button";
          return "textbox";
        }
        return el.isContentEditable ? "textbox" : tag;
      };
      const sel =
        "input:not([type=hidden]), textarea, select, button, a[href], [role=button], [role=checkbox], [role=radio], [role=combobox], [role=switch], [role=option], [contenteditable=true]";
      const elements: unknown[] = [];
      for (const node of Array.from(document.querySelectorAll(sel))) {
        const el = node as HTMLElement;
        const role = roleOf(el);
        const isFile = role === "file";
        const vis = visible(el);
        if (!vis && !isFile) continue;
        if (role === "link" && elements.length > 400) continue;
        let ref = el.getAttribute("data-hh-ref");
        if (!ref) {
          w.__hhRefSeq! += 1;
          ref = `e${w.__hhRefSeq}`;
          el.setAttribute("data-hh-ref", ref);
        }
        const input = el as HTMLInputElement;
        const label = labelFor(el).slice(0, 200);
        const tag = el.tagName.toLowerCase();
        let value: string | null = null;
        let options: string[] | null = null;
        if (tag === "select") {
          const s = el as HTMLSelectElement;
          value = s.selectedOptions[0]?.textContent?.trim() ?? null;
          options = Array.from(s.options).map((o) => o.textContent?.trim() ?? "");
        } else if (
          tag === "textarea" ||
          (tag === "input" && !["checkbox", "radio", "file", "submit", "button"].includes(input.type))
        ) {
          value = input.value;
        } else if (isFile) {
          value = input.files?.length
            ? Array.from(input.files)
                .map((f) => f.name)
                .join(", ")
            : null;
          const near = el
            .closest(".field, .form-group, li, div")
            ?.querySelector(".filename, [data-filename], .file-name");
          if (!value && near) value = text(near) || null;
        }
        const describedBy = el.getAttribute("aria-describedby");
        const err = describedBy
          ? describedBy
              .split(/\s+/)
              .map((id) => document.getElementById(id))
              .filter((x) => x && /error|invalid/i.test(`${x.className} ${x.id}`))
              .map((x) => text(x))
              .join(" ")
          : "";
        const near = el
          .closest(".field, .form-group, .application-question, li")
          ?.querySelector(".error, .field-error, .invalid-feedback, [role=alert]");
        const buttonish = role === "button" || (tag === "input" && input.type === "submit");
        const btnText = `${text(el)} ${input.value ?? ""}`.trim();
        elements.push({
          ref,
          role,
          tag,
          type: tag === "input" ? input.type : null,
          name: el.getAttribute("name"),
          label,
          required: input.required === true || el.getAttribute("aria-required") === "true" || /\*\s*$|✱/.test(label),
          value,
          checked:
            role === "checkbox" || role === "radio" || role === "switch"
              ? (input.checked ?? el.getAttribute("aria-checked") === "true")
              : null,
          options: options
            ? options.slice(0, 40).concat(options.length > 40 ? [`…(${options.length} options)`] : [])
            : null,
          disabled: input.disabled === true || el.getAttribute("aria-disabled") === "true",
          invalid: el.getAttribute("aria-invalid") === "true",
          error: (err || text(near ?? null) || "").slice(0, 200) || null,
          hidden: isFile ? !(el.parentElement ? visible(el.parentElement) : true) : !vis,
          finalSubmit: buttonish && FINAL.test(btnText) && !NAV.test(btnText),
          group: el.closest("fieldset")?.querySelector("legend")?.textContent?.trim() ?? null,
        });
      }
      const errors = Array.from(
        document.querySelectorAll(
          "[role=alert], .error, .errors, .field-error, .invalid-feedback, .error-message, [aria-live=assertive]",
        ),
      )
        .filter((e) => visible(e))
        .map((e) => text(e))
        .filter((t) => t.length > 0 && t.length < 300);
      return {
        url: location.href,
        title: document.title,
        headings: Array.from(document.querySelectorAll("h1, h2, h3"))
          .filter((h) => visible(h))
          .map((h) => text(h))
          .filter(Boolean)
          .slice(0, 12),
        errors: [...new Set(errors)].slice(0, 20),
        elements: elements as never,
      };
    },
    { finalSrc: FINAL_SUBMIT.source, navSrc: STEP_NAV.source },
  );
}

/** Compact text form for the model (one line per element). */
export function formatSnapshot(s: PageSnapshot, opts: { maxElements?: number } = {}): string {
  const lines = [`URL: ${s.url}`, `Title: ${s.title}`];
  if (s.headings.length) lines.push(`Headings: ${s.headings.join(" | ")}`);
  if (s.errors.length) lines.push(`Errors on page: ${s.errors.join(" | ")}`);
  for (const e of s.elements.slice(0, opts.maxElements ?? 250)) {
    const parts = [
      `[${e.ref}] ${e.role}${e.type && e.role === "textbox" && e.type !== "text" ? `(${e.type})` : ""} "${e.label}"`,
    ];
    if (e.required) parts.push("*");
    if (e.name) parts.push(`name=${e.name}`);
    if (e.group) parts.push(`group="${e.group}"`);
    if (e.value !== null && e.role !== "button") parts.push(`value=${JSON.stringify(e.value.slice(0, 80))}`);
    if (e.checked !== null) parts.push(e.checked ? "checked" : "unchecked");
    if (e.options) parts.push(`options=[${e.options.join(" | ")}]`);
    if (e.disabled) parts.push("disabled");
    if (e.invalid || e.error) parts.push(`INVALID${e.error ? `: ${e.error}` : ""}`);
    if (e.hidden) parts.push("(hidden input)");
    if (e.finalSubmit) parts.push("[FINAL SUBMIT: use submit_application]");
    lines.push(parts.join(" "));
  }
  if (s.elements.length > (opts.maxElements ?? 250))
    lines.push(`… ${s.elements.length - (opts.maxElements ?? 250)} more elements`);
  return lines.join("\n");
}

export function refLocator(page: Page, ref: string): Locator {
  return page.locator(`[data-hh-ref="${ref}"]`).first();
}
