import { describe, expect, it } from "vitest";
import { decToHex, emailsIn, hexToDec, looksLikeMessage, rowIds, searchHash } from "./gmail";
import { plainChromeArgs } from "./runtime";

describe("Gmail screen helpers", () => {
  it("converts Gmail's legacy hex ids and thread-f/msg-f decimals both ways", () => {
    expect(hexToDec("18c8f2a7b3d4e5f6")).toBe(BigInt("0x18c8f2a7b3d4e5f6").toString());
    expect(decToHex(hexToDec("18c8f2a7b3d4e5f6"))).toBe("18c8f2a7b3d4e5f6");
  });

  it("reads row ids from legacy attributes, else from the permanent thread id", () => {
    expect(rowIds({ legacyThread: "18c8f2a7b3d4e5f6", perm: "", msg: "18c8f2a7b3d4e600" })).toEqual({
      threadId: "18c8f2a7b3d4e5f6",
      messageId: "18c8f2a7b3d4e600",
    });
    const t = hexToDec("18c8f2a7b3d4e5f6");
    const m = hexToDec("18c8f2a7b3d4e600");
    expect(rowIds({ legacyThread: "", perm: `#thread-f:${t}|msg-f:${m}`, msg: "" })).toEqual({
      threadId: "18c8f2a7b3d4e5f6",
      messageId: "18c8f2a7b3d4e600",
    });
    // No message id anywhere: a thread's id is its first message's.
    expect(rowIds({ legacyThread: "", perm: `#thread-f:${t}`, msg: "" })?.messageId).toBe("18c8f2a7b3d4e5f6");
    expect(rowIds({ legacyThread: "", perm: "#thread-a:r-123", msg: "" })).toBeNull();
  });

  it("writes search routes the way Gmail does", () => {
    expect(searchHash("from:(a@b.com) newer_than:1d")).toBe("#search/from%3A(a%40b.com)+newer_than%3A1d");
    expect(searchHash("in:sent", 2)).toBe("#search/in%3Asent/p2");
  });

  it("tells an original message from an HTML page", () => {
    expect(looksLikeMessage(Buffer.from("Received: by x\r\nFrom: a@b.com\r\nSubject: hi\r\n\r\nbody"))).toBe(true);
    expect(looksLikeMessage(Buffer.from("<!doctype html><title>Sign in</title>"))).toBe(false);
    expect(looksLikeMessage(Buffer.from("just text"))).toBe(false);
  });

  it("finds addresses in display strings", () => {
    expect(emailsIn('"Priya Sharma" <Priya.Sharma@Acme.com>, bob@x.io')).toEqual(["priya.sharma@acme.com", "bob@x.io"]);
  });

  it("opens the plain sign-in window with Playwright's keychain settings, so the worker can read the cookies", () => {
    const args = plainChromeArgs("https://accounts.google.com/", "/tmp/profile");
    expect(args).toEqual(
      expect.arrayContaining(["--user-data-dir=/tmp/profile", "--use-mock-keychain", "--password-store=basic"]),
    );
    expect(args.at(-1)).toBe("https://accounts.google.com/");
    expect(args.join(" ")).not.toContain("remote-debugging");
  });
});
