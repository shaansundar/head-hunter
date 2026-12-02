import Anthropic from "@anthropic-ai/sdk";

/**
 * A fake Anthropic transport: the real SDK runs against a scripted `fetch`, so the tool runner, parse helpers
 * and batches are exercised end to end without network access.
 */
export interface MockUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface MockMessage {
  content: Record<string, unknown>[];
  stop_reason: string;
  usage?: MockUsage;
  model?: string;
  stop_details?: Record<string, unknown>;
}

export type MockReply = MockMessage | ((body: Record<string, unknown>) => MockMessage);

let counter = 0;
const nextId = (p: string) => `${p}_${(++counter).toString().padStart(6, "0")}`;

export function text(t: string, usage?: MockUsage): MockMessage {
  return { content: [{ type: "text", text: t }], stop_reason: "end_turn", usage };
}

export function toolUse(name: string, input: unknown, usage?: MockUsage, id?: string): MockMessage {
  return {
    content: [{ type: "tool_use", id: id ?? nextId("toolu"), name, input }],
    stop_reason: "tool_use",
    usage,
  };
}

export function submit(input: unknown, usage?: MockUsage): MockMessage {
  return toolUse("submit_result", input, usage);
}

export function refusal(): MockMessage {
  return { content: [], stop_reason: "refusal", stop_details: { category: "cyber", explanation: "test" } };
}

function fullMessage(m: MockMessage, body: Record<string, unknown>) {
  return {
    id: nextId("msg"),
    type: "message",
    role: "assistant",
    model: m.model ?? (body.model as string) ?? "claude-opus-5-5",
    content: m.content,
    stop_reason: m.stop_reason,
    stop_sequence: null,
    ...(m.stop_details ? { stop_details: m.stop_details } : {}),
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      ...m.usage,
    },
  };
}

function sse(msg: ReturnType<typeof fullMessage>): Response {
  const events: [string, unknown][] = [];
  events.push(["message_start", { type: "message_start", message: { ...msg, content: [], stop_reason: null } }]);
  msg.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push([
        "content_block_start",
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      ]);
      events.push([
        "content_block_delta",
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      ]);
    } else if (block.type === "tool_use") {
      events.push([
        "content_block_start",
        { type: "content_block_start", index, content_block: { ...block, input: {} } },
      ]);
      events.push([
        "content_block_delta",
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
      ]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push([
    "message_delta",
    { type: "message_delta", delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage },
  ]);
  events.push(["message_stop", { type: "message_stop" }]);
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "request-id": "req_mock" },
  });
}

export interface RecordedRequest {
  url: string;
  method: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export class MockAnthropic {
  readonly requests: RecordedRequest[] = [];
  private replies: MockReply[];
  batches = new Map<string, { requests: { custom_id: string; params: Record<string, unknown> }[]; ended: boolean }>();
  batchReply: (customId: string, params: Record<string, unknown>) => MockMessage = () => text("ok");

  constructor(replies: MockReply[] = []) {
    this.replies = [...replies];
  }

  push(...r: MockReply[]) {
    this.replies.push(...r);
  }

  private routes: { match: string; replies: MockReply[] }[] = [];
  /**
   * Replies for requests whose system prompt contains `match` (e.g. an agent's prompt heading), consumed in order.
   * Routed requests don't use the global queue, so interleaved agents can be scripted independently.
   */
  route(match: string, ...replies: MockReply[]) {
    let r = this.routes.find((x) => x.match === match);
    if (!r) {
      r = { match, replies: [] };
      this.routes.push(r);
    }
    r.replies.push(...replies);
  }

  /** Requests whose system prompt contains `match`. */
  requestsFor(match: string) {
    return this.messageRequests.filter((r) => JSON.stringify(r.body.system ?? "").includes(match));
  }

  get messageRequests() {
    return this.requests.filter((r) => /\/v1\/messages(\?|$)/.test(r.url));
  }

  client(): Anthropic {
    return new Anthropic({ apiKey: "sk-ant-test", fetch: this.fetch as unknown as typeof fetch, maxRetries: 0 });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    this.requests.push({ url, method, body, headers });
    const json = (o: unknown, status = 200) =>
      new Response(JSON.stringify(o), {
        status,
        headers: { "content-type": "application/json", "request-id": "req_mock" },
      });

    const batchMatch = url.match(/\/v1\/messages\/batches(?:\/([^/?]+))?(\/results)?/);
    if (batchMatch) {
      const [, id, results] = batchMatch;
      if (!id && method === "POST") {
        const bid = nextId("msgbatch");
        this.batches.set(bid, {
          requests: body.requests as { custom_id: string; params: Record<string, unknown> }[],
          ended: false,
        });
        return json(this.batchObject(bid));
      }
      if (id && results) {
        const b = this.batches.get(id)!;
        const lines = b.requests.map((r) =>
          JSON.stringify({
            custom_id: r.custom_id,
            result: { type: "succeeded", message: fullMessage(this.batchReply(r.custom_id, r.params), r.params) },
          }),
        );
        return new Response(`${lines.join("\n")}\n`, {
          status: 200,
          headers: { "content-type": "application/x-jsonl" },
        });
      }
      if (id) return json(this.batchObject(id));
    }

    const sys = JSON.stringify(body.system ?? "");
    const routed = this.routes.find((x) => sys.includes(x.match));
    const next = routed ? routed.replies.shift() : this.replies.shift();
    if (!next)
      return json({ type: "error", error: { type: "invalid_request_error", message: "mock: no reply queued" } }, 400);
    const m = typeof next === "function" ? next(body) : next;
    const msg = fullMessage(m, body);
    return body.stream ? sse(msg) : json(msg);
  };

  endAllBatches() {
    for (const b of this.batches.values()) b.ended = true;
  }

  private batchObject(id: string) {
    const b = this.batches.get(id);
    const n = b?.requests.length ?? 0;
    return {
      id,
      type: "message_batch",
      processing_status: b?.ended ? "ended" : "in_progress",
      request_counts: {
        processing: b?.ended ? 0 : n,
        succeeded: b?.ended ? n : 0,
        errored: 0,
        canceled: 0,
        expired: 0,
      },
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      ended_at: b?.ended ? new Date().toISOString() : null,
      cancel_initiated_at: null,
      archived_at: null,
      results_url: b?.ended ? `https://api.anthropic.com/v1/messages/batches/${id}/results` : null,
    };
  }
}
