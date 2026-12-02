import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataPaths } from "@hh/core";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RESUME_PKG_DIR = path.resolve(HERE, "..");
export const BUILTIN_TEMPLATES_DIR = path.join(RESUME_PKG_DIR, "templates");
export const FONTS_DIR = path.join(RESUME_PKG_DIR, "fonts");
export const LIB_FILE = path.join(BUILTIN_TEMPLATES_DIR, "_lib", "hh.typ");

/** Recreated/custom templates live outside the repo, with the user's data. */
export function userTemplatesDir(): string {
  return path.join(dataPaths.root(), "templates");
}

export interface TemplateInfo {
  name: string;
  label: string;
  description: string;
  dir: string;
  kind: "gallery" | "recreated" | "custom" | "letter";
  atsSafe: boolean;
  defaults: { font_size: number; min_font_size: number; leading: number; margin: number; spacing: number };
}

/** Minimal flat TOML reader (key = value with strings, numbers and booleans). */
export function parseFlatToml(src: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const raw of src.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const v = m[2]!.trim();
    if (v.startsWith('"')) out[m[1]!] = JSON.parse(v);
    else if (v === "true" || v === "false") out[m[1]!] = v === "true";
    else if (!Number.isNaN(Number(v))) out[m[1]!] = Number(v);
    else out[m[1]!] = v;
  }
  return out;
}

function readTemplate(dir: string, kind: TemplateInfo["kind"]): TemplateInfo | null {
  const tomlPath = path.join(dir, "template.toml");
  if (!fs.existsSync(tomlPath) || !fs.existsSync(path.join(dir, "main.typ"))) return null;
  const t = parseFlatToml(fs.readFileSync(tomlPath, "utf8"));
  const name = String(t.name ?? path.basename(dir));
  return {
    name,
    label: String(t.label ?? name),
    description: String(t.description ?? ""),
    dir,
    kind:
      t.kind === "letter"
        ? "letter"
        : kind === "gallery"
          ? "gallery"
          : (String(t.source ?? kind) as TemplateInfo["kind"]),
    atsSafe: t.ats_safe === true,
    defaults: {
      font_size: Number(t.font_size ?? 10.5),
      min_font_size: Number(t.min_font_size ?? 10),
      leading: Number(t.leading ?? 0.55),
      margin: Number(t.margin ?? 0.75),
      spacing: Number(t.spacing ?? 1),
    },
  };
}

/** Loads a template from any directory (tests, recreated designs). */
export function loadTemplateDir(dir: string, kind: TemplateInfo["kind"] = "custom"): TemplateInfo {
  const t = readTemplate(dir, kind);
  if (!t) throw new Error(`no template (template.toml + main.typ) in ${dir}`);
  return t;
}

export function listTemplates(): TemplateInfo[] {
  const out: TemplateInfo[] = [];
  for (const d of fs.readdirSync(BUILTIN_TEMPLATES_DIR)) {
    if (d.startsWith("_")) continue;
    const t = readTemplate(path.join(BUILTIN_TEMPLATES_DIR, d), "gallery");
    if (t) out.push(t);
  }
  const user = userTemplatesDir();
  if (fs.existsSync(user)) {
    for (const d of fs.readdirSync(user)) {
      if (d.includes(".rejected-")) continue;
      const t = readTemplate(path.join(user, d), "recreated");
      if (t) out.push(t);
    }
  }
  return out;
}

/** A short hash of a template's files and the shared library: changes whenever its rendering can change. */
export function templateHash(t: TemplateInfo): string {
  const h = createHash("sha1");
  for (const f of fs.readdirSync(t.dir).sort()) {
    const p = path.join(t.dir, f);
    if (fs.statSync(p).isFile()) h.update(f).update(fs.readFileSync(p));
  }
  h.update(fs.readFileSync(LIB_FILE));
  return h.digest("hex").slice(0, 12);
}

export function getTemplate(name: string): TemplateInfo {
  const t = listTemplates().find((x) => x.name === name);
  if (!t) throw new Error(`unknown template "${name}"`);
  return t;
}

/** The ATS-safe variant to route to for strict ATSes (Workday, Taleo, iCIMS, SuccessFactors). */
export const STRICT_ATS = new Set(["workday", "taleo", "icims", "successfactors"]);

export function templateForAts(preferred: string, atsType: string | null | undefined): string {
  if (atsType && STRICT_ATS.has(atsType.toLowerCase())) {
    const t = listTemplates().find((x) => x.name === preferred);
    return t?.atsSafe && t.kind === "gallery" && preferred === "ats-plain" ? preferred : "ats-plain";
  }
  return preferred;
}
