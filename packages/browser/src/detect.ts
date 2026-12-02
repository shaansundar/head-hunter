import type { Page } from "playwright";

export interface Detection {
  captcha: string | null;
  checkpoint: boolean;
  loginWall: boolean;
  rateLimited: boolean;
  validationErrors: string[];
  confirmation: { matched: boolean; reason: string | null };
  url: string;
}

const CAPTCHA_FRAMES = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha/i;
export const CONFIRM_TEXT =
  /thank(s| you) for (applying|your application|your interest)|application (has been |was )?(received|submitted|sent)|we('|’)ve received your application|successfully (submitted|applied)|your application is (complete|in)/i;
const CONFIRM_URL =
  /\/(thank-?you|thanks|confirmation|confirm(ed)?|success|submitted|application-complete)(\b|\/|\.|\?|$)/i;
const RATE_TEXT =
  /too many requests|rate limit|unusual (traffic|activity)|try again later|temporarily (blocked|restricted)/i;
const CHECKPOINT =
  /\/checkpoint\/|\/challenge\/|security verification|verify (that )?you('|’)?re (a )?human|are you a robot/i;
const LOGIN_TEXT = /^(sign in|log ?in|welcome back)\b/i;

/** URL and DOM detectors (SPEC §17): CAPTCHA, checkpoint, login wall, rate limit, validation errors, confirmation. */
export async function detect(page: Page): Promise<Detection> {
  const url = page.url();
  const frames = page.frames().map((f) => f.url());
  const dom = await page
    .evaluate(() => {
      const t = (s: string) => Array.from(document.querySelectorAll(s));
      const visible = (el: Element) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      };
      return {
        // biome-ignore lint/performance/useDomNodeTextContent: rendered text only (hidden steps must not match)
        body: (document.body?.innerText ?? "").slice(0, 20_000),
        headings: t("h1, h2")
          .filter(visible)
          .map((h) => (h.textContent ?? "").trim()),
        captchaDom: t(".g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], iframe[title*=captcha i]").length > 0,
        password: t("input[type=password]").filter(visible).length,
        formFields: t("input:not([type=hidden]), textarea, select").filter(visible).length,
        errors: (() => {
          const out: string[] = [];
          const used = new Set<Element>();
          const labelOf = (el: Element) => {
            const id = (el as HTMLElement).id;
            const l = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : el.closest("label");
            return (
              (el as HTMLElement).getAttribute("aria-label") ??
              l?.textContent ??
              (el as HTMLInputElement).name ??
              "field"
            ).trim();
          };
          for (const el of t("[aria-invalid=true]")) {
            const ids = ((el as HTMLElement).getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
            const msgs = ids.map((i) => document.getElementById(i)).filter((x): x is HTMLElement => !!x);
            for (const m of msgs) used.add(m);
            out.push(`${labelOf(el)}: ${msgs.map((m) => (m.textContent ?? "").trim()).join(" ") || "invalid"}`);
          }
          for (const e of t("[role=alert], .error, .field-error, .invalid-feedback, .error-message")) {
            if (used.has(e) || !visible(e)) continue;
            const txt = (e.textContent ?? "").trim();
            if (txt && txt.length < 300) out.push(txt);
          }
          return out;
        })(),
      };
    })
    .catch(() => ({
      body: "",
      headings: [] as string[],
      captchaDom: false,
      password: 0,
      formFields: 0,
      errors: [] as string[],
    }));
  const captchaFrame = frames.find((f) => CAPTCHA_FRAMES.test(f));
  const confirmByUrl = CONFIRM_URL.test(new URL(url).pathname);
  const confirmByText = CONFIRM_TEXT.test(dom.headings.join(" ")) || CONFIRM_TEXT.test(dom.body.slice(0, 4000));
  return {
    url,
    captcha: captchaFrame ? captchaFrame.split("?")[0]! : dom.captchaDom ? "captcha widget" : null,
    checkpoint: CHECKPOINT.test(url) || CHECKPOINT.test(dom.headings.join(" ")),
    loginWall:
      dom.password > 0 && (LOGIN_TEXT.test(dom.headings.join(" ")) || /\/(login|signin|sign-in|auth)\b/i.test(url)),
    rateLimited: RATE_TEXT.test(dom.body.slice(0, 5000)),
    validationErrors: [...new Set(dom.errors)].slice(0, 20),
    confirmation: {
      matched: (confirmByText || confirmByUrl) && dom.errors.length === 0,
      reason: confirmByText ? "confirmation text" : confirmByUrl ? "confirmation URL" : null,
    },
  };
}
