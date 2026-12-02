import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  // e2e runs a second server against the test database with its own build dir.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  transpilePackages: ["@hh/core", "@hh/db", "@hh/resume", "@hh/sources", "@hh/llm"],
  serverExternalPackages: ["pg", "pg-boss", "pino", "@napi-rs/keyring", "playwright", "pino-pretty", "thread-stream"],
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  turbopack: { root: path.join(import.meta.dirname, "../..") },
  devIndicators: false,
};

export default config;
