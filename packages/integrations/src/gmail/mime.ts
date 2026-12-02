import { randomBytes } from "node:crypto";

export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Message-ID of the message being replied to (threading). */
  inReplyTo?: string | null;
  references?: string[];
  attachments?: { filename: string; mime: string; content: Buffer }[];
  /** Extra headers, e.g. List-Unsubscribe for the opt-out line. */
  headers?: Record<string, string>;
}

function encodeHeader(v: string): string {
  // RFC 2047 for non-ASCII header values.
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

function wrap76(b64: string): string {
  return b64.replace(/(.{76})/g, "$1\r\n");
}

/** Builds an RFC 2822 message (multipart when there is HTML or attachments). */
export function buildMime(m: OutgoingEmail, opts: { messageId?: string; date?: Date } = {}): string {
  const boundary = `hh_${randomBytes(8).toString("hex")}`;
  const alt = `hh_alt_${randomBytes(8).toString("hex")}`;
  const domain = m.from.split("@")[1]?.replace(/>.*/, "") ?? "localhost";
  const headers: string[] = [
    `From: ${encodeHeader(m.from)}`,
    `To: ${encodeHeader(m.to)}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${(opts.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${opts.messageId ?? `<hh.${randomBytes(10).toString("hex")}@${domain}>`}`,
    "MIME-Version: 1.0",
  ];
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`);
  if (m.references?.length || m.inReplyTo)
    headers.push(`References: ${[...(m.references ?? []), m.inReplyTo].filter(Boolean).join(" ")}`);
  for (const [k, v] of Object.entries(m.headers ?? {})) headers.push(`${k}: ${v}`);
  const textPart = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(m.text, "utf8").toString("base64")),
  ].join("\r\n");
  const htmlPart = m.html
    ? [
        "Content-Type: text/html; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        wrap76(Buffer.from(m.html, "utf8").toString("base64")),
      ].join("\r\n")
    : null;
  const body = htmlPart
    ? [
        `Content-Type: multipart/alternative; boundary="${alt}"`,
        "",
        `--${alt}`,
        textPart,
        `--${alt}`,
        htmlPart,
        `--${alt}--`,
      ].join("\r\n")
    : textPart;
  if (!m.attachments?.length) {
    return htmlPart ? [...headers, body].join("\r\n") : [...headers, textPart].join("\r\n");
  }
  const parts = [`--${boundary}`, body];
  for (const a of m.attachments) {
    parts.push(
      `--${boundary}`,
      [
        `Content-Type: ${a.mime}; name="${a.filename}"`,
        `Content-Disposition: attachment; filename="${a.filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        wrap76(a.content.toString("base64")),
      ].join("\r\n"),
    );
  }
  parts.push(`--${boundary}--`);
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
}

export function toBase64Url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface GmailPart {
  mimeType?: string | null;
  body?: { data?: string | null } | null;
  parts?: GmailPart[] | null;
  headers?: { name?: string | null; value?: string | null }[] | null;
}

function decodeB64Url(d: string): string {
  return Buffer.from(d.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

/** Plain-text body of a Gmail message payload (text/plain preferred, else stripped HTML). */
export function extractBody(p: GmailPart | null | undefined): string {
  if (!p) return "";
  const walk = (part: GmailPart, want: string): string | null => {
    if (part.mimeType === want && part.body?.data) return decodeB64Url(part.body.data);
    for (const c of part.parts ?? []) {
      const r = walk(c, want);
      if (r) return r;
    }
    return null;
  };
  const text = walk(p, "text/plain");
  if (text) return text;
  const html = walk(p, "text/html") ?? (p.body?.data ? decodeB64Url(p.body.data) : "");
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function header(p: GmailPart | null | undefined, name: string): string {
  return p?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/** One-time codes and verification links in an email (for `read_otp_email`). */
export function extractOtp(text: string): { code: string | null; link: string | null } {
  const code =
    text.match(/\b(?:code|otp|pin|passcode|verification code)\b[^\d]{0,40}(\d{4,8})\b/i)?.[1] ??
    text.match(/\b(\d{6})\b(?=[^\d]*(?:is your|expires|valid))/i)?.[1] ??
    null;
  const link =
    text.match(/https?:\/\/[^\s"'<>]*(?:verif|confirm|activate|validate|magic|token|login)[^\s"'<>]*/i)?.[0] ?? null;
  return { code, link };
}
