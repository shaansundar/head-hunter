import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import { env } from "./env";
import { dataPaths } from "./paths";

const REDACT = [
  "*.apiKey",
  "*.api_key",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.refresh_token",
  "*.password",
  "*.secret",
  "*.authorization",
  "headers.authorization",
];

const loggers = new Map<string, pino.Logger>();

/** Process logger: JSON lines to ~/.headhunter/logs/<process>.log plus stdout. Secrets are redacted. */
export function createLogger(processName: string): pino.Logger {
  const existing = loggers.get(processName);
  if (existing) return existing;
  const level = env().LOG_LEVEL;
  const streamLevel = (level === "silent" ? "fatal" : level) as pino.Level;
  const streams: pino.StreamEntry[] = [{ level: streamLevel, stream: pino.destination({ dest: 1, sync: true }) }];
  if (env().NODE_ENV !== "test") {
    try {
      fs.mkdirSync(dataPaths.logs(), { recursive: true });
      streams.push({
        level: streamLevel,
        stream: pino.destination({ dest: path.join(dataPaths.logs(), `${processName}.log`), mkdir: true, sync: false }),
      });
    } catch {
      // logging to file is best-effort
    }
  }
  const logger = pino({ level, base: { proc: processName }, redact: REDACT }, pino.multistream(streams));
  loggers.set(processName, logger);
  return logger;
}

export type Logger = pino.Logger;
