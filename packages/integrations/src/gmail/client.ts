import http from "node:http";
import { gmail as gmailApi } from "@googleapis/gmail";
import { OAuth2Client } from "google-auth-library";
import { keychain, SECRET_NAMES } from "../keychain";
import type { GmailPart, OutgoingEmail } from "./mime";

/**
 * The subset of Gmail the system uses: the Gmail API (`realGmail`), the Gmail screen in the Headhunter Chrome
 * (`browserGmail` in @hh/browser, ADR 006) or an in-memory fake in tests.
 */
export interface GmailApi {
  /** Which backend this is (absent on older fakes). */
  readonly kind?: "api" | "browser" | "fake";
  profile(): Promise<{ email: string; historyId: string }>;
  listMessages(q: {
    query?: string;
    maxResults?: number;
    labelIds?: string[];
  }): Promise<{ id: string; threadId: string }[]>;
  getMessage(id: string): Promise<{
    id: string;
    threadId: string;
    labelIds: string[];
    snippet: string;
    internalDate: string;
    payload: GmailPart;
  }>;
  history(startHistoryId: string): Promise<{ historyId: string; addedIds: string[] } | null>;
  send(raw: string, threadId?: string | null): Promise<{ id: string; threadId: string }>;
  /**
   * Backends that can't send raw MIME (the Gmail screen) send the message themselves and report the Message-ID Gmail
   * gave it. When present, `sendGmail` uses this instead of `send`. Custom headers may be dropped.
   */
  sendEmail?(
    email: OutgoingEmail,
    threadId?: string | null,
  ): Promise<{ id: string; threadId: string; messageId: string }>;
  /** Returns "" when the backend can't label (the Gmail screen): `labelMessage` then skips labelling. */
  ensureLabel(name: string): Promise<string>;
  modify(id: string, add: string[], remove?: string[]): Promise<void>;
}

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
];

interface ClientJson {
  installed?: { client_id: string; client_secret: string };
  web?: { client_id: string; client_secret: string };
}

function oauthClient(redirectUri?: string): OAuth2Client {
  const raw = keychain.get(SECRET_NAMES.gmailClient);
  if (!raw) throw new Error("Gmail OAuth client missing: run `pnpm hh gmail:auth --client <client_secret.json>`");
  const j = JSON.parse(raw) as ClientJson;
  const c = j.installed ?? j.web;
  if (!c) throw new Error("GMAIL_OAUTH_CLIENT must be a Desktop-app OAuth client JSON");
  return new OAuth2Client({ clientId: c.client_id, clientSecret: c.client_secret, redirectUri });
}

export function gmailConfigured(): boolean {
  return !!keychain.get(SECRET_NAMES.gmailClient) && !!keychain.get(SECRET_NAMES.gmailToken);
}

/** The real Gmail client (refresh token from Keychain). */
export function realGmail(): GmailApi {
  const auth = oauthClient();
  const refresh = keychain.get(SECRET_NAMES.gmailToken);
  if (!refresh) throw new Error("Gmail is not authorized: run `pnpm hh gmail:auth`");
  auth.setCredentials({ refresh_token: refresh });
  const g = gmailApi({ version: "v1", auth });
  const labelCache = new Map<string, string>();
  return {
    kind: "api",
    async profile() {
      const r = await g.users.getProfile({ userId: "me" });
      return { email: r.data.emailAddress ?? "", historyId: String(r.data.historyId ?? "") };
    },
    async listMessages(q) {
      const r = await g.users.messages.list({
        userId: "me",
        q: q.query,
        maxResults: q.maxResults ?? 50,
        labelIds: q.labelIds,
      });
      return (r.data.messages ?? []).map((m) => ({ id: m.id!, threadId: m.threadId! }));
    },
    async getMessage(id) {
      const r = await g.users.messages.get({ userId: "me", id, format: "full" });
      return {
        id: r.data.id!,
        threadId: r.data.threadId!,
        labelIds: r.data.labelIds ?? [],
        snippet: r.data.snippet ?? "",
        internalDate: r.data.internalDate ?? String(Date.now()),
        payload: (r.data.payload ?? {}) as GmailPart,
      };
    },
    async history(startHistoryId) {
      try {
        const ids: string[] = [];
        let pageToken: string | undefined;
        let historyId = startHistoryId;
        do {
          const r = await g.users.history.list({
            userId: "me",
            startHistoryId,
            historyTypes: ["messageAdded"],
            pageToken,
          });
          for (const h of r.data.history ?? [])
            for (const m of h.messagesAdded ?? []) if (m.message?.id) ids.push(m.message.id);
          historyId = String(r.data.historyId ?? historyId);
          pageToken = r.data.nextPageToken ?? undefined;
        } while (pageToken);
        return { historyId, addedIds: [...new Set(ids)] };
      } catch (e) {
        // 404: history id too old → caller falls back to a time-window list
        if ((e as { code?: number }).code === 404) return null;
        throw e;
      }
    },
    async send(raw, threadId) {
      const r = await g.users.messages.send({ userId: "me", requestBody: { raw, threadId: threadId ?? undefined } });
      return { id: r.data.id!, threadId: r.data.threadId! };
    },
    async ensureLabel(name) {
      const hit = labelCache.get(name);
      if (hit) return hit;
      const list = await g.users.labels.list({ userId: "me" });
      for (const l of list.data.labels ?? []) if (l.name && l.id) labelCache.set(l.name, l.id);
      if (!labelCache.has(name)) {
        const c = await g.users.labels.create({
          userId: "me",
          requestBody: { name, labelListVisibility: "labelShow", messageListVisibility: "show" },
        });
        labelCache.set(name, c.data.id!);
      }
      return labelCache.get(name)!;
    },
    async modify(id, add, remove = []) {
      await g.users.messages.modify({ userId: "me", id, requestBody: { addLabelIds: add, removeLabelIds: remove } });
    },
  };
}

/**
 * Desktop OAuth loopback flow (`hh gmail:auth`): opens the consent page, waits for the redirect on 127.0.0.1,
 * exchanges the code and stores the refresh token in Keychain. Set the consent screen to "In production":
 * "Testing" refresh tokens expire after 7 days.
 */
export async function runGmailLoopbackAuth(open: (url: string) => void, port = 53682): Promise<{ email: string }> {
  const redirect = `http://127.0.0.1:${port}/oauth2callback`;
  const client = oauthClient(redirect);
  const url = client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: GMAIL_SCOPES });
  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", redirect);
      const c = u.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(
        c
          ? "Headhunter is connected to Gmail. You can close this tab."
          : `Authorization failed: ${u.searchParams.get("error")}`,
      );
      server.close();
      c ? resolve(c) : reject(new Error(u.searchParams.get("error") ?? "no code"));
    });
    server.listen(port, "127.0.0.1", () => open(url));
    setTimeout(() => {
      server.close();
      reject(new Error("timed out waiting for the Google consent redirect"));
    }, 5 * 60_000);
  });
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) throw new Error("Google returned no refresh token; revoke the app's access and retry");
  keychain.set(SECRET_NAMES.gmailToken, tokens.refresh_token);
  client.setCredentials(tokens);
  const g = gmailApi({ version: "v1", auth: client });
  const p = await g.users.getProfile({ userId: "me" });
  return { email: p.data.emailAddress ?? "" };
}
