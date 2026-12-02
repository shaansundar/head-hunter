import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { TemplateData } from "./rmd/typst";
import { FONTS_DIR, LIB_FILE, type TemplateInfo } from "./templates";

const run = promisify(execFile);

export interface LayoutParams {
  font_size?: number;
  leading?: number;
  margin?: number;
  spacing_scale?: number;
  paper?: "a4" | "us-letter";
}

export interface Marker {
  id: string;
  kind: string;
  page?: number;
  x?: number;
  y?: number;
  pages?: number;
  width?: number;
  height?: number;
  margin?: number;
  font_size?: number;
  leading?: number;
}

export interface CompileResult {
  pdf: Buffer;
  markers: Marker[];
  pages: number;
  ms: number;
  png?: Buffer[];
  svg?: string[];
}

export class TypstError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

function inputArgs(params: LayoutParams): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) if (v !== undefined) out.push("--input", `${k}=${v}`);
  return out;
}

/** Writes the template project (main.typ + hh.typ + data.json) into a temp dir. */
export function prepareProject(template: TemplateInfo, data: TemplateData, dir?: string): string {
  const work = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "hh-typst-"));
  for (const f of fs.readdirSync(template.dir)) {
    const src = path.join(template.dir, f);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(work, f));
  }
  fs.copyFileSync(LIB_FILE, path.join(work, "hh.typ"));
  fs.writeFileSync(path.join(work, "data.json"), JSON.stringify(data));
  return work;
}

/**
 * Compiles with the Typst CLI in a temp dir, bundled fonts only (--ignore-system-fonts so server and browser
 * render identically), with a timeout. Reads the <hh-pos> markers with `typst query`.
 */
export async function compileTypst(args: {
  template: TemplateInfo;
  data: TemplateData;
  params?: LayoutParams;
  formats?: ("png" | "svg")[];
  ppi?: number;
  timeoutMs?: number;
  keepDir?: boolean;
}): Promise<CompileResult> {
  const t0 = Date.now();
  const work = prepareProject(args.template, args.data);
  const common = ["--root", work, "--font-path", FONTS_DIR, "--ignore-system-fonts", ...inputArgs(args.params ?? {})];
  const opts = { cwd: work, timeout: args.timeoutMs ?? 30_000, maxBuffer: 32 * 1024 * 1024 };
  try {
    const pdfPath = path.join(work, "out.pdf");
    const [, q] = await Promise.all([
      run("typst", ["compile", ...common, "main.typ", pdfPath], opts),
      run("typst", ["query", ...common, "main.typ", "<hh-pos>", "--field", "value", "--format", "json"], opts),
    ]);
    const markers = JSON.parse(q.stdout) as Marker[];
    const doc = markers.find((m) => m.kind === "doc");
    const res: CompileResult = {
      pdf: fs.readFileSync(pdfPath),
      markers,
      pages: doc?.pages ?? 1,
      ms: 0,
    };
    if (args.formats?.includes("png")) {
      await run(
        "typst",
        [
          "compile",
          ...common,
          "--format",
          "png",
          "--ppi",
          String(args.ppi ?? 110),
          "main.typ",
          path.join(work, "page-{0p}.png"),
        ],
        opts,
      );
      res.png = fs
        .readdirSync(work)
        .filter((f) => /^page-\d+\.png$/.test(f))
        .sort()
        .map((f) => fs.readFileSync(path.join(work, f)));
    }
    if (args.formats?.includes("svg")) {
      await run("typst", ["compile", ...common, "--format", "svg", "main.typ", path.join(work, "page-{0p}.svg")], opts);
      res.svg = fs
        .readdirSync(work)
        .filter((f) => /^page-\d+\.svg$/.test(f))
        .sort()
        .map((f) => fs.readFileSync(path.join(work, f), "utf8"));
    }
    res.ms = Date.now() - t0;
    return res;
  } catch (e) {
    const err = e as { stderr?: string; message?: string; killed?: boolean };
    if (err.killed) throw new TypstError("typst timed out", err.stderr ?? "");
    const stderr = String(err.stderr ?? err.message ?? e);
    const first = stderr.split("\n").find((l) => l.startsWith("error")) ?? stderr.split("\n")[0] ?? "typst failed";
    throw new TypstError(first.trim(), stderr);
  } finally {
    if (!args.keepDir) fs.rmSync(work, { recursive: true, force: true });
  }
}
