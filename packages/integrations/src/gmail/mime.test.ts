import { describe, expect, it } from "vitest";
import { buildMime, extractBody, extractOtp, header, toBase64Url } from "./mime";

describe("gmail mime", () => {
  it("builds a threaded RFC 2822 reply with UTF-8 subject and an attachment", () => {
    const raw = buildMime(
      {
        from: "me@example.com",
        to: "Hiring Manager <hm@acme.com>",
        subject: "Re: Data Engineer — Bengaluru",
        text: "Thanks for the reply.\nBest,",
        inReplyTo: "<abc@mail.acme.com>",
        references: ["<root@mail.acme.com>"],
        attachments: [{ filename: "resume.pdf", mime: "application/pdf", content: Buffer.from("%PDF-1.7") }],
        headers: { "List-Unsubscribe": "<mailto:me@example.com?subject=unsubscribe>" },
      },
      { messageId: "<hh.1@example.com>", date: new Date("2026-11-30T05:00:00Z") },
    );
    expect(raw).toContain("In-Reply-To: <abc@mail.acme.com>");
    expect(raw).toContain("References: <root@mail.acme.com> <abc@mail.acme.com>");
    expect(raw).toContain("Message-ID: <hh.1@example.com>");
    expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(raw).toContain('Content-Disposition: attachment; filename="resume.pdf"');
    expect(raw).toContain("List-Unsubscribe:");
    expect(raw.split("\r\n").every((l) => l.length <= 998)).toBe(true);
    expect(toBase64Url(raw)).not.toMatch(/[+/=]/);
  });

  it("extracts text bodies from nested multipart payloads, falling back to stripped HTML", () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    const payload = {
      mimeType: "multipart/mixed",
      headers: [{ name: "Subject", value: "Your code" }],
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [{ mimeType: "text/html", body: { data: b64("<p>Hello<br>world &amp; co</p><style>x{}</style>") } }],
        },
      ],
    };
    expect(extractBody(payload)).toBe("Hello\nworld & co");
    expect(header(payload, "subject")).toBe("Your code");
    const plain = {
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/plain", body: { data: b64("plain wins") } },
        { mimeType: "text/html", body: { data: b64("<b>html</b>") } },
      ],
    };
    expect(extractBody(plain)).toBe("plain wins");
  });

  it("finds OTP codes and verification links", () => {
    expect(extractOtp("Your verification code is 482913. It expires in 10 minutes.")).toEqual({
      code: "482913",
      link: null,
    });
    expect(extractOtp("Use OTP: 7731 to continue").code).toBe("7731");
    expect(extractOtp("Click https://acme.myworkdayjobs.com/verify?token=abc123 to confirm").link).toBe(
      "https://acme.myworkdayjobs.com/verify?token=abc123",
    );
    expect(extractOtp("We received your application for Data Engineer (req 123456).")).toEqual({
      code: null,
      link: null,
    });
  });
});
