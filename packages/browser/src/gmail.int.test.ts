import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionGateway, MemoryGatewayStore, UncertainOutcomeError } from "@hh/core";
import { emails, eq, getDb, setSetting } from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { labelMessage, readOtpEmail, sendGmail, syncGmail } from "@hh/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { browserGmail, GmailScreenError, GmailSignedOutError, gmailMode } from "./gmail";
import { BrowserManager } from "./runtime";
import { startPracticeRange } from "./testing/range-server";

/** Gmail through its screen (ADR 006), against the practice range's Gmail-like page. */
describe("Gmail through its screen", () => {
  let range: Awaited<ReturnType<typeof startPracticeRange>>;
  let b: BrowserManager;
  let api: ReturnType<typeof browserGmail>;
  beforeAll(async () => {
    range = await startPracticeRange(3793);
    b = new BrowserManager({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "hh-chrome-gmail-")),
      headless: true,
      lock: false,
    });
    api = browserGmail({
      browser: b,
      base: `${range.url}/gmail`,
      pollMs: 300,
      confirmTimeoutMs: 12_000,
      undoWindowMs: 1_500,
      listTimeoutMs: 10_000,
    });
  });
  beforeEach(async () => {
    await resetTestDb();
    range.gmail.reset();
  });
  afterAll(async () => {
    await b.close();
    await range.close();
  });

  it("syncs the newest message of each conversation, then only what's new after the time cursor", async () => {
    const g = range.gmail;
    const ack = g.deliver({
      from: "Acme Recruiting <no-reply@greenhouse.io>",
      subject: "Thanks for applying to Acme",
      text: "We received your application.",
    });
    g.deliver({ from: "Deals <promo@shop.example>", subject: "50% off socks", text: "Buy now" });
    expect(await api.profile()).toMatchObject({ email: "owner@example.com" });

    const first = await syncGmail(api);
    expect(first).toMatchObject({ fetched: 2 });
    expect(first.toTriage).toHaveLength(1);
    const [row] = await getDb().select().from(emails).where(eq(emails.gmailId, ack.hex));
    expect(row).toMatchObject({
      direction: "in",
      threadId: ack.threadHex,
      from: "Acme Recruiting <no-reply@greenhouse.io>",
      subject: "Thanks for applying to Acme",
    });
    expect(row!.bodyText).toContain("We received your application.");
    expect(row!.extracted).toMatchObject({ messageId: ack.messageId });

    // A reply arrives in the conversation: the cursor search finds it; nothing is stored twice.
    const reply = g.deliver({
      from: "Priya <priya@acme.com>",
      subject: "Re: Thanks for applying to Acme",
      text: "Could you do a call on Tuesday?",
      inThread: ack.threadHex,
    });
    const second = await syncGmail(api);
    expect(second).toMatchObject({ fetched: 1 });
    const [r2] = await getDb().select().from(emails).where(eq(emails.gmailId, reply.hex));
    expect(r2).toMatchObject({ threadId: ack.threadHex, extracted: { inReplyTo: ack.messageId } });
    expect((await syncGmail(api)).fetched).toBe(0);
  });

  it("reads a one-time code for an application", async () => {
    range.gmail.deliver({
      from: "Acme Careers <noreply@myworkday.com>",
      subject: "Verify your candidate account",
      text: "Your verification code is 482913. It expires in 15 minutes.",
    });
    const otp = await readOtpEmail(api, {
      senderHint: "myworkday.com",
      since: new Date(Date.now() - 60_000),
      timeoutMs: 5_000,
      pollMs: 500,
    });
    expect(otp?.code).toBe("482913");
  });

  it("sends new mail through compose above the signature, confirms it in Sent and records Gmail's ids", async () => {
    const g = range.gmail;
    const sent = await sendGmail(api, {
      from: "",
      to: "Priya Sharma <priya@acme.com>",
      subject: "Data engineering at Acme",
      text: "Hi Priya,\n\nI applied for the Senior Data Engineer role.\n\nThanks",
    });
    const out = g.sent();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ to: "priya@acme.com", subject: "Data engineering at Acme" });
    expect(out[0]!.text).toMatch(
      /^Hi Priya,\s+I applied for the Senior Data Engineer role\.\s+Thanks\s+--\s+Owner signature/,
    );
    expect(sent).toEqual({ gmailId: out[0]!.hex, threadId: out[0]!.threadHex, messageId: out[0]!.messageId });
    const [row] = await getDb().select().from(emails).where(eq(emails.gmailId, out[0]!.hex));
    expect(row).toMatchObject({
      direction: "out",
      classification: "sent",
      extracted: { messageId: out[0]!.messageId },
    });
  });

  it("sends a follow-up as a reply in the same conversation", async () => {
    const g = range.gmail;
    const first = await sendGmail(api, {
      from: "",
      to: "priya@acme.com",
      subject: "Data engineering at Acme",
      text: "Hi Priya, a first note.",
    });
    const follow = await sendGmail(
      api,
      {
        from: "",
        to: "priya@acme.com",
        subject: "Re: Data engineering at Acme",
        text: "Just following up on my note.",
        inReplyTo: first.messageId,
        headers: { "List-Unsubscribe": "<mailto:?subject=unsubscribe>" },
      },
      first.threadId,
    );
    const out = g.sent();
    expect(out).toHaveLength(2);
    expect(follow.threadId).toBe(first.threadId);
    expect(out[1]).toMatchObject({ threadHex: first.threadId, inReplyTo: first.messageId, to: "priya@acme.com" });
    expect(out[1]!.text).toContain("Just following up on my note.");
    expect(follow.messageId).toBe(out[1]!.messageId);

    // A reply box that shows names only: the last message's participants prove the recipient.
    g.state.replyChips = false;
    await sendGmail(
      api,
      { from: "", to: "priya@acme.com", subject: "Re: Data engineering at Acme", text: "One last nudge." },
      first.threadId,
    );
    expect(g.sent()).toHaveLength(3);
  });

  it("won't reply when the conversation would go to someone else, and sends nothing", async () => {
    const t = range.gmail.deliver({ from: "Someone Else <else@other.com>", subject: "Hello", text: "hi" });
    const err = await sendGmail(
      api,
      { from: "", to: "priya@acme.com", subject: "Re: Hello", text: "x" },
      t.threadHex,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(GmailScreenError);
    expect(String(err.message)).toContain(
      "recipients don't match: expected priya@acme.com, the screen shows else@other.com",
    );
    expect(range.gmail.sent()).toHaveLength(0);
  });

  it("Gmail refusing to send is a definite failure; a send that never reaches Sent is uncertain", async () => {
    const g = range.gmail;
    const mail = { from: "", to: "priya@acme.com", subject: "Hello", text: "Hello there." };
    g.state.sendBehavior = "alert";
    const refused = await sendGmail(api, mail).catch((e) => e);
    expect(refused).toBeInstanceOf(GmailScreenError);
    expect(String(refused.message)).toContain("Please specify at least one recipient");
    expect(refused).not.toBeInstanceOf(UncertainOutcomeError);

    g.state.sendBehavior = "silent";
    await expect(sendGmail(api, mail)).rejects.toBeInstanceOf(UncertainOutcomeError);
    expect(g.sent()).toHaveLength(0);

    // Through the gateway: an uncertain send keeps its idempotency key, so the same email can't go out twice.
    const gw = new ActionGateway({ store: new MemoryGatewayStore() });
    const attempt = () =>
      gw.execute({
        type: "email.send_self",
        idempotencyKey: "email:gmail-screen-test:1",
        target: { kind: "owner", id: "owner@example.com" },
        meta: { recipientDomain: "example.com" },
        perform: async () => {
          const s = await sendGmail(api, { ...mail, to: "owner@example.com" });
          return { result: s, externalId: s.gmailId };
        },
      });
    expect(await attempt()).toMatchObject({ status: "failed", uncertain: true });
    g.state.sendBehavior = "ok";
    expect(await attempt()).toMatchObject({ status: "blocked", reason: "uncertain_previous_attempt" });
    expect(g.sent()).toHaveLength(0);
  });

  it("skips labels without touching Gmail, reports a read-only diagnosis, and notices a signed-out session", async () => {
    const g = range.gmail;
    const m = g.deliver({ from: "Acme <jobs@acme.com>", subject: "Your application", text: "Thanks" });
    await labelMessage(api, m.hex, "interview_invite");

    expect(await api.diagnose()).toEqual({
      account: "owner@example.com",
      locale: "en",
      recentThreads: 1,
      rowsWithMessageIds: 1,
      afterSearchThreads: 1,
      sourceReadable: true,
      sourceHasMessageId: true,
    });

    g.state.signedIn = false;
    await b.closeSession("gmail");
    await expect(api.profile()).rejects.toBeInstanceOf(GmailSignedOutError);
  });

  it("picks the Gmail screen once the browser session is signed in", async () => {
    expect(await gmailMode()).toBeNull();
    await setSetting("browser_sessions", {
      gmail: {
        loginUrl: "https://accounts.google.com/",
        checkUrl: "https://mail.google.com/mail/u/0/",
        status: "ok",
        lastOkAt: new Date().toISOString(),
        lastCheckAt: new Date().toISOString(),
        account: "owner@example.com",
      },
    });
    expect(await gmailMode()).toBe("browser");
  });
});
