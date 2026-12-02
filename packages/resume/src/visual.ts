import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const run = promisify(execFile);

/** Renders PDF pages to PNGs at a fixed width (pdftoppm), so two documents can be compared pixel by pixel. */
export async function pdfToPngs(pdf: Buffer, opts: { width?: number; maxPages?: number } = {}): Promise<Buffer[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-render-"));
  try {
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, pdf);
    await run(
      "pdftoppm",
      [
        "-png",
        "-scale-to-x",
        String(opts.width ?? 900),
        "-scale-to-y",
        "-1",
        "-l",
        String(opts.maxPages ?? 3),
        file,
        path.join(dir, "p"),
      ],
      { timeout: 30_000 },
    );
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".png"))
      .sort()
      .map((f) => fs.readFileSync(path.join(dir, f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function crop(png: PNG, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const src = y * png.width * 4;
    out.set(png.data.subarray(src, src + width * 4), y * width * 4);
  }
  return out;
}

/** Downsamples RGBA by an integer factor (box filter) to compare layout rather than glyph details. */
function downsample(data: Uint8Array, width: number, height: number, f: number) {
  const w = Math.floor(width / f);
  const h = Math.floor(height / f);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const acc = [0, 0, 0, 0];
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) {
          const i = ((y * f + dy) * width + (x * f + dx)) * 4;
          for (let c = 0; c < 4; c++) acc[c]! += data[i + c]!;
        }
      }
      const o = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = acc[c]! / (f * f);
    }
  }
  return { data: out, width: w, height: h };
}

export interface Similarity {
  /** 0..1, 1 = identical (pixel agreement after light downsampling). */
  score: number;
  mismatched: number;
  total: number;
  diffPng?: Buffer;
}

/**
 * Visual similarity of two page images (pixelmatch on a 3× downsampled render, so layout, weight and spacing
 * dominate over sub-pixel glyph differences).
 */
export function visualSimilarity(a: Buffer, b: Buffer, opts: { withDiff?: boolean; factor?: number } = {}): Similarity {
  const A = PNG.sync.read(a);
  const B = PNG.sync.read(b);
  const width = Math.min(A.width, B.width);
  const height = Math.min(A.height, B.height);
  const f = opts.factor ?? 3;
  const da = downsample(crop(A, width, height), width, height, f);
  const db = downsample(crop(B, width, height), width, height, f);
  const diff = opts.withDiff ? new PNG({ width: da.width, height: da.height }) : null;
  const mismatched = pixelmatch(da.data, db.data, diff ? diff.data : null, da.width, da.height, { threshold: 0.2 });
  // Score against the "ink" union (pixels that are not near-white in either page): blank paper agreeing with
  // blank paper says nothing about the design.
  let ink = 0;
  const lum = (d: Uint8Array, i: number) => 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
  for (let i = 0; i < da.data.length; i += 4) if (lum(da.data, i) < 235 || lum(db.data, i) < 235) ink++;
  // Height difference (e.g. Letter vs A4) counts as mismatch.
  const heightPenalty = Math.abs(A.height - B.height) / Math.max(A.height, B.height);
  const score = Math.max(0, (1 - Math.min(1, mismatched / Math.max(1, ink))) * (1 - heightPenalty));
  return { score, mismatched, total: ink, diffPng: diff ? PNG.sync.write(diff) : undefined };
}
