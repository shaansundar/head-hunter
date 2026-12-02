import { Entry } from "@napi-rs/keyring";

/** Keychain service name for every Headhunter secret (SPEC §18). */
export const KEYCHAIN_SERVICE = "headhunter";

/** Well-known secret names. The env var of the same name (upper-cased, `/` and `-` → `_`) overrides Keychain. */
export const SECRET_NAMES = {
  anthropicApiKey: "ANTHROPIC_API_KEY",
  /** Optional long-lived Claude Code login from `claude setup-token` (unattended runs, ADR 005). */
  claudeCodeOauthToken: "CLAUDE_CODE_OAUTH_TOKEN",
  gmailClient: "GMAIL_OAUTH_CLIENT",
  gmailToken: "GMAIL_REFRESH_TOKEN",
  telegramToken: "TELEGRAM_BOT_TOKEN",
  telegramChatId: "TELEGRAM_CHAT_ID",
  monidApiKey: "MONID_API_KEY",
} as const;

export function envNameFor(account: string): string {
  return account.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

export interface SecretStore {
  get(account: string): string | null;
  set(account: string, value: string): void;
  delete(account: string): boolean;
}

/** macOS Keychain via @napi-rs/keyring, with env override. Secrets never go to the DB, logs or prompts. */
export const keychain: SecretStore = {
  get(account) {
    const fromEnv = process.env[envNameFor(account)];
    if (fromEnv && fromEnv.length > 0) return fromEnv;
    try {
      return new Entry(KEYCHAIN_SERVICE, account).getPassword() ?? null;
    } catch {
      return null;
    }
  },
  set(account, value) {
    new Entry(KEYCHAIN_SERVICE, account).setPassword(value);
  },
  delete(account) {
    try {
      return new Entry(KEYCHAIN_SERVICE, account).deletePassword();
    } catch {
      return false;
    }
  },
};

/** Checks that the Keychain is usable (write, read back, delete a probe entry). */
export function probeKeychain(): { ok: boolean; error?: string } {
  const account = "__hh_probe__";
  try {
    const e = new Entry(KEYCHAIN_SERVICE, account);
    e.setPassword("ok");
    const v = e.getPassword();
    e.deletePassword();
    return v === "ok" ? { ok: true } : { ok: false, error: "read-back mismatch" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
