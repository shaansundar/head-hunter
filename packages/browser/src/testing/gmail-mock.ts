import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { buildMime } from "@hh/integrations";

/**
 * A Gmail-like screen for the practice range (ADR 006): the same page globals, list rows, conversation markup,
 * compose and reply boxes, alert dialog and "download original" URL that `browserGmail` relies on, backed by an
 * in-memory mailbox with Gmail-style search. It never talks to Google.
 */
export interface GmailMockMessage {
  dec: string;
  hex: string;
  threadHex: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  date: number;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  sent: boolean;
  /** Sent mail appears in Sent only after Gmail's undo window. */
  visibleAt: number;
}

export interface GmailMockState {
  email: string;
  signedIn: boolean;
  /** ok: sends; alert: Gmail refuses with an error dialog; silent: the compose closes but nothing is sent. */
  sendBehavior: "ok" | "alert" | "silent";
  sendDelayMs: number;
  /** false: the reply box shows recipient names only (no addresses), like a collapsed Gmail reply. */
  replyChips: boolean;
  messages: GmailMockMessage[];
}

const addr = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase();
const nameOf = (s: string) => s.match(/^\s*"?([^"<]+?)"?\s*</)?.[1] ?? addr(s);

function matches(m: GmailMockMessage, q: string, now: number): boolean {
  const tokens = q.match(/-?[a-z_0-9]+:\([^)]*\)|-?[a-z_0-9]+:"[^"]*"|"[^"]*"|\S+/gi) ?? [];
  for (const tok of tokens) {
    const neg = tok.startsWith("-");
    const t = neg ? tok.slice(1) : tok;
    const i = t.indexOf(":");
    const key = i > 0 ? t.slice(0, i).toLowerCase() : "";
    const v = (i > 0 ? t.slice(i + 1) : t)
      .replace(/^\(|\)$/g, "")
      .replace(/^"|"$/g, "")
      .toLowerCase();
    let ok: boolean;
    switch (key) {
      case "from":
        ok = m.from.toLowerCase().includes(v);
        break;
      case "to":
        ok = m.to.toLowerCase().includes(v);
        break;
      case "subject":
        ok = m.subject.toLowerCase().includes(v);
        break;
      case "in":
        ok = v === "sent" ? m.sent : v === "inbox" ? !m.sent : v === "anywhere";
        break;
      case "newer_than": {
        const n = Number.parseInt(v, 10);
        const unit = v.endsWith("h") ? 3_600_000 : v.endsWith("m") ? 2_592_000_000 : 86_400_000;
        ok = m.date >= now - n * unit;
        break;
      }
      case "after":
        ok = m.date / 1000 > Number(v);
        break;
      case "rfc822msgid":
        ok = m.messageId.replace(/^<|>$/g, "").toLowerCase() === v;
        break;
      default:
        ok = `${m.subject} ${m.text}`.toLowerCase().includes(v);
    }
    if (neg ? ok : !ok) return false;
  }
  return true;
}

export function createGmailMock(email = "owner@example.com") {
  const state: GmailMockState = {
    email,
    signedIn: true,
    sendBehavior: "ok",
    sendDelayMs: 1_000,
    replyChips: true,
    messages: [],
  };
  let seq = 0n;
  const nextId = () => {
    seq += 1n;
    const n = 0x18f0000000000000n + seq * 0x1001n;
    return { dec: n.toString(10), hex: n.toString(16) };
  };

  function add(m: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    sent: boolean;
    thread?: GmailMockMessage[];
    date?: number;
    visibleAt?: number;
  }): GmailMockMessage {
    const id = nextId();
    const last = m.thread?.at(-1);
    const msg: GmailMockMessage = {
      ...id,
      threadHex: m.thread?.[0]?.threadHex ?? id.hex,
      from: m.from,
      to: m.to,
      subject: m.subject,
      text: m.text,
      html: m.html,
      date: m.date ?? Date.now(),
      messageId: `<mock.${id.hex}@mail.example>`,
      inReplyTo: last?.messageId,
      references: m.thread?.map((x) => x.messageId),
      sent: m.sent,
      visibleAt: m.visibleAt ?? 0,
    };
    state.messages.push(msg);
    return msg;
  }

  const thread = (hex: string) =>
    state.messages.filter((m) => m.threadHex === hex && m.visibleAt <= Date.now()).sort((a, b) => a.date - b.date);

  /** An email arriving in the inbox (optionally a reply in an existing conversation). */
  function deliver(m: { from: string; subject: string; text: string; inThread?: string; date?: number }) {
    return add({
      from: m.from,
      to: state.email,
      subject: m.subject,
      text: m.text,
      sent: false,
      thread: m.inThread ? thread(m.inThread) : undefined,
      date: m.date,
    });
  }

  function search(q: string, page: number) {
    const now = Date.now();
    const visible = state.messages.filter((m) => m.visibleAt <= now);
    const threads = new Map<string, GmailMockMessage[]>();
    for (const m of visible) (threads.get(m.threadHex) ?? threads.set(m.threadHex, []).get(m.threadHex)!).push(m);
    const rows = [...threads.values()]
      .filter((msgs) => msgs.some((m) => matches(m, q, now)))
      .map((msgs) => msgs.sort((a, b) => a.date - b.date))
      .sort((a, b) => b.at(-1)!.date - a.at(-1)!.date)
      .map((msgs) => {
        const last = msgs.at(-1)!;
        return {
          threadHex: msgs[0]!.threadHex,
          threadDec: BigInt(`0x${msgs[0]!.threadHex}`).toString(10),
          lastHex: last.hex,
          fromAddr: addr(last.from),
          fromName: nameOf(last.from),
          subject: msgs[0]!.subject,
          snippet: last.text.slice(0, 80),
        };
      });
    return rows.slice((page - 1) * 50, page * 50);
  }

  function raw(m: GmailMockMessage): string {
    return buildMime(
      {
        from: m.from,
        to: m.to,
        subject: m.subject,
        text: m.text,
        html: m.html,
        inReplyTo: m.inReplyTo,
        references: m.references?.slice(0, -1),
      },
      { messageId: m.messageId, date: new Date(m.date) },
    );
  }

  const send = (res: http.ServerResponse, status: number, body: string, type = "application/json") => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };

  /** Handles /gmail/... requests; false when the path isn't the mock's. */
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (!p.startsWith("/gmail/")) return false;
    if (p === "/gmail/accounts/ServiceLogin") {
      send(res, 200, "<!doctype html><title>Sign in - Google Accounts</title><h1>Sign in</h1>", "text/html");
      return true;
    }
    if (/^\/gmail\/mail\/u\/0\/?$/.test(p)) {
      if (!state.signedIn) {
        res.writeHead(302, { location: "/gmail/accounts/ServiceLogin" });
        res.end();
        return true;
      }
      if (url.searchParams.get("view") === "att") {
        const perm = url.searchParams.get("permmsgid")?.match(/msg-f:(\d+)/)?.[1];
        const th = url.searchParams.get("th");
        const m = state.messages.find((x) => (perm ? x.dec === perm : x.hex === th));
        if (!m) send(res, 404, "<!doctype html><title>Error</title>", "text/html");
        else send(res, 200, raw(m), "text/plain; charset=utf-8");
        return true;
      }
      const html = fs
        .readFileSync(path.join(repoRoot(), "fixtures", "ats-forms", "gmail", "app.html"), "utf8")
        .replaceAll("__EMAIL__", state.email);
      send(res, 200, html, "text/html; charset=utf-8");
      return true;
    }
    if (p === "/gmail/__api/search") {
      send(res, 200, JSON.stringify(search(url.searchParams.get("q") ?? "", Number(url.searchParams.get("p") ?? 1))));
      return true;
    }
    if (p === "/gmail/__api/thread") {
      const msgs = thread(url.searchParams.get("th") ?? "");
      send(
        res,
        200,
        JSON.stringify(
          msgs.length
            ? {
                hex: msgs[0]!.threadHex,
                dec: BigInt(`0x${msgs[0]!.threadHex}`).toString(10),
                subject: msgs[0]!.subject,
                replyChips: state.replyChips,
                messages: msgs.map((m) => ({
                  hex: m.hex,
                  dec: m.dec,
                  fromAddr: addr(m.from),
                  fromName: nameOf(m.from),
                  toAddr: addr(m.to),
                  text: m.text,
                })),
              }
            : null,
        ),
      );
      return true;
    }
    if (p === "/gmail/__api/send" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        to: string[];
        subject: string;
        text: string;
        html: string;
        threadHex?: string;
      };
      if (state.sendBehavior === "alert" || !b.to.length) {
        send(res, 200, JSON.stringify({ ok: false, alert: "Please specify at least one recipient." }));
        return true;
      }
      if (state.sendBehavior === "ok") {
        const t = b.threadHex ? thread(b.threadHex) : undefined;
        add({
          from: state.email,
          to: b.to.join(", "),
          subject: t?.length ? `Re: ${t[0]!.subject.replace(/^re:\s*/i, "")}` : b.subject,
          text: b.text,
          html: b.html,
          sent: true,
          thread: t?.length ? t : undefined,
          visibleAt: Date.now() + state.sendDelayMs,
        });
      }
      send(res, 200, JSON.stringify({ ok: true }));
      return true;
    }
    return false;
  }

  return {
    state,
    deliver,
    handle,
    reset() {
      state.signedIn = true;
      state.sendBehavior = "ok";
      state.sendDelayMs = 1_000;
      state.replyChips = true;
      state.messages.length = 0;
    },
    sent: () => state.messages.filter((m) => m.sent),
  };
}

export type GmailMock = ReturnType<typeof createGmailMock>;
