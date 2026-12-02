import type { GmailApi } from "./client";
import type { GmailPart } from "./mime";

interface FakeMsg {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string;
  subject: string;
  body: string;
  date: Date;
  messageId: string;
  inReplyTo?: string;
}

/** In-memory Gmail for tests: a mailbox, a history counter and a record of sends. */
export class FakeGmail implements GmailApi {
  readonly kind = "fake" as const;
  msgs: FakeMsg[] = [];
  sent: { raw: string; threadId?: string | null; decoded: string }[] = [];
  labels = new Map<string, string>();
  historyId = 1000;
  private addedSince = new Map<number, string[]>();
  constructor(readonly email = "owner@example.com") {}

  deliver(m: Partial<FakeMsg> & { from: string; subject: string; body: string }): FakeMsg {
    const id = `m${this.msgs.length + 1}`;
    const msg: FakeMsg = {
      ...m,
      id,
      threadId: m.threadId ?? `t${this.msgs.length + 1}`,
      labelIds: m.labelIds ?? ["INBOX"],
      to: m.to ?? this.email,
      date: m.date ?? new Date(),
      messageId: m.messageId ?? `<${id}@mail.example>`,
    };
    this.msgs.push(msg);
    this.historyId++;
    this.addedSince.set(this.historyId, [id]);
    return msg;
  }

  async profile() {
    return { email: this.email, historyId: String(this.historyId) };
  }
  async listMessages(q: { query?: string; maxResults?: number }) {
    let list = [...this.msgs];
    const from = q.query?.match(/from:\(?([^)\s]+)\)?/)?.[1];
    if (from) list = list.filter((m) => m.from.toLowerCase().includes(from.toLowerCase()));
    const newer = q.query?.match(/newer_than:(\d+)([dhm])/);
    if (newer) {
      const ms = Number(newer[1]) * (newer[2] === "d" ? 86_400_000 : newer[2] === "h" ? 3_600_000 : 60_000);
      list = list.filter((m) => m.date.getTime() > Date.now() - ms);
    }
    return list
      .reverse()
      .slice(0, q.maxResults ?? 50)
      .map((m) => ({ id: m.id, threadId: m.threadId }));
  }
  async getMessage(id: string) {
    const m = this.msgs.find((x) => x.id === id);
    if (!m) throw new Error(`no message ${id}`);
    const payload: GmailPart = {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: m.from },
        { name: "To", value: m.to },
        { name: "Subject", value: m.subject },
        { name: "Message-ID", value: m.messageId },
        ...(m.inReplyTo ? [{ name: "In-Reply-To", value: m.inReplyTo }] : []),
      ],
      body: { data: Buffer.from(m.body).toString("base64url") },
    };
    return {
      id: m.id,
      threadId: m.threadId,
      labelIds: m.labelIds,
      snippet: m.body.slice(0, 100),
      internalDate: String(m.date.getTime()),
      payload,
    };
  }
  async history(start: string) {
    const ids = [...this.addedSince.entries()].filter(([h]) => h > Number(start)).flatMap(([, v]) => v);
    return { historyId: String(this.historyId), addedIds: ids };
  }
  async send(raw: string, threadId?: string | null) {
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    this.sent.push({ raw, threadId, decoded });
    const subject = decoded.match(/^Subject: (.*)$/m)?.[1] ?? "";
    const to = decoded.match(/^To: (.*)$/m)?.[1] ?? "";
    const m = this.deliver({
      from: this.email,
      to,
      subject,
      body: decoded.split("\r\n\r\n").slice(1).join("\n"),
      threadId: threadId ?? undefined,
      labelIds: ["SENT"],
    });
    return { id: m.id, threadId: m.threadId };
  }
  async ensureLabel(name: string) {
    if (!this.labels.has(name)) this.labels.set(name, `Label_${this.labels.size + 1}`);
    return this.labels.get(name)!;
  }
  async modify(id: string, add: string[]) {
    const m = this.msgs.find((x) => x.id === id);
    if (m) m.labelIds.push(...add);
  }
}
