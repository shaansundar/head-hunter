import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataPaths } from "@hh/core";
import { eq } from "drizzle-orm";
import { getDb } from "./client";
import { artifacts } from "./schema";

export type Artifact = typeof artifacts.$inferSelect;

const EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "application/json": "json",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "message/rfc822": "eml",
};

/** Content-addressed artifact store: ~/.headhunter/artifacts/{sha256}.{ext}, recorded in `artifacts`. Immutable. */
export async function storeArtifact(
  data: Buffer | Uint8Array | string,
  opts: { kind: string; mime: string; meta?: Record<string, unknown> },
): Promise<Artifact> {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const [existing] = await getDb().select().from(artifacts).where(eq(artifacts.sha256, sha256)).limit(1);
  if (existing) return existing;
  const dir = dataPaths.artifacts();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sha256}.${EXT[opts.mime] ?? "bin"}`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf, { mode: 0o600 });
  const [row] = await getDb()
    .insert(artifacts)
    .values({ sha256, kind: opts.kind, path: file, bytes: buf.length, mime: opts.mime, meta: opts.meta ?? {} })
    .onConflictDoNothing({ target: artifacts.sha256 })
    .returning();
  if (row) return row;
  const [again] = await getDb().select().from(artifacts).where(eq(artifacts.sha256, sha256)).limit(1);
  return again!;
}

export async function getArtifact(id: string): Promise<Artifact | null> {
  const [row] = await getDb().select().from(artifacts).where(eq(artifacts.id, id)).limit(1);
  return row ?? null;
}

export function readArtifactFile(a: Artifact): Buffer {
  return fs.readFileSync(a.path);
}
