/**
 * Complex-image mode: 2×2 split with overlap, then merge tile SVGs.
 * Splitting uses Pillow (same stack as text raster).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export type TileMeta = {
  index: number;
  /** Crop origin in full image */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Exclusive core region in full image (no overlap ownership) */
  coreX: number;
  coreY: number;
  coreW: number;
  coreH: number;
  path: string;
};

export type SplitResult = {
  fullW: number;
  fullH: number;
  overlapPx: number;
  tiles: TileMeta[];
};

const SPLIT_SCRIPT = `
import json, sys
from PIL import Image

src, out_dir, overlap_ratio = sys.argv[1], sys.argv[2], float(sys.argv[3])
img = Image.open(src)
img = img.convert("RGB")
W, H = img.size
ov = max(8, int(round(min(W, H) * overlap_ratio)))
mid_x, mid_y = W // 2, H // 2

# crop boxes (left, upper, right, lower)
crops = [
    (0, 0, min(W, mid_x + ov), min(H, mid_y + ov)),
    (max(0, mid_x - ov), 0, W, min(H, mid_y + ov)),
    (0, max(0, mid_y - ov), min(W, mid_x + ov), H),
    (max(0, mid_x - ov), max(0, mid_y - ov), W, H),
]
# exclusive cores
cores = [
    (0, 0, mid_x, mid_y),
    (mid_x, 0, W, mid_y),
    (0, mid_y, mid_x, H),
    (mid_x, mid_y, W, H),
]

tiles = []
for i, (box, core) in enumerate(zip(crops, cores)):
    x0, y0, x1, y1 = box
    cx0, cy0, cx1, cy1 = core
    tile = img.crop(box)
    p = f"{out_dir}/tile_{i}.png"
    tile.save(p, format="PNG")
    tiles.append({
        "index": i,
        "x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0,
        "coreX": cx0, "coreY": cy0, "coreW": cx1 - cx0, "coreH": cy1 - cy0,
        "path": p,
    })

print(json.dumps({"fullW": W, "fullH": H, "overlapPx": ov, "tiles": tiles}, ensure_ascii=False))
`;

function runPythonJson(args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', SPLIT_SCRIPT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`切图失败: ${err.slice(0, 400) || `exit ${code}`}`));
        return;
      }
      try {
        resolve(JSON.parse(out.trim()));
      } catch (e: any) {
        reject(new Error(`切图结果解析失败: ${e?.message || e}`));
      }
    });
  });
}

export async function splitImageToQuadrants(
  imagePath: string,
  outDir: string,
  overlapRatio = 0.08,
): Promise<SplitResult> {
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.existsSync(imagePath)) {
    throw new Error(`源图不存在: ${imagePath}`);
  }
  const data = await runPythonJson([imagePath, outDir, String(overlapRatio)]);
  return {
    fullW: Number(data.fullW),
    fullH: Number(data.fullH),
    overlapPx: Number(data.overlapPx),
    tiles: (data.tiles || []).map((t: any) => ({
      index: Number(t.index),
      x: Number(t.x),
      y: Number(t.y),
      w: Number(t.w),
      h: Number(t.h),
      coreX: Number(t.coreX),
      coreY: Number(t.coreY),
      coreW: Number(t.coreW),
      coreH: Number(t.coreH),
      path: String(t.path),
    })),
  };
}

function extractSvgSize(svg: string): { w: number; h: number } {
  const vb = svg.match(/viewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*["']/i);
  if (vb) {
    return { w: Math.abs(Number(vb[3])) || 1024, h: Math.abs(Number(vb[4])) || 1024 };
  }
  const wh = svg.match(/<svg\b[^>]*\bwidth\s*=\s*["']([\d.]+)/i);
  const hh = svg.match(/<svg\b[^>]*\bheight\s*=\s*["']([\d.]+)/i);
  return {
    w: wh ? Number(wh[1]) || 1024 : 1024,
    h: hh ? Number(hh[1]) || 1024 : 1024,
  };
}

function extractInner(svg: string): string {
  const open = svg.match(/<svg\b[^>]*>/i);
  if (!open || open.index == null) return svg;
  const start = open.index + open[0].length;
  const close = svg.toLowerCase().lastIndexOf('</svg>');
  if (close < start) return svg.slice(start);
  return svg.slice(start, close);
}

/** Prefix id="..." and url(#...) / href="#..." to avoid collisions across tiles. */
function prefixSvgIds(inner: string, prefix: string): string {
  let s = inner;
  s = s.replace(/\bid=(["'])([^"']+)\1/gi, (_m, q, id) => `id=${q}${prefix}${id}${q}`);
  s = s.replace(/url\((["']?)#([^)"']+)\1\)/gi, (_m, q, id) => `url(${q}#${prefix}${id}${q})`);
  s = s.replace(/\b(href|xlink:href)=(["'])#([^"']+)\2/gi, (_m, attr, q, id) => `${attr}=${q}#${prefix}${id}${q}`);
  return s;
}

export function mergeTileSvgs(
  split: SplitResult,
  tileSvgs: Array<{ index: number; svg: string }>,
): string {
  const byIndex = new Map(tileSvgs.map((t) => [t.index, t.svg]));
  const parts: string[] = [];

  for (const tile of split.tiles) {
    const raw = byIndex.get(tile.index);
    if (!raw) continue;
    const size = extractSvgSize(raw);
    const inner = prefixSvgIds(extractInner(raw), `t${tile.index}_`);
    const sx = tile.w / (size.w || 1024);
    const sy = tile.h / (size.h || 1024);
    // Clip to exclusive core in tile-local coordinates
    const clipX = tile.coreX - tile.x;
    const clipY = tile.coreY - tile.y;
    const clipId = `clip_t${tile.index}`;
    parts.push(
      `<defs><clipPath id="${clipId}">`
      + `<rect x="${clipX}" y="${clipY}" width="${tile.coreW}" height="${tile.coreH}"/>`
      + `</clipPath></defs>`
      + `<g transform="translate(${tile.x},${tile.y})">`
      + `<g clip-path="url(#${clipId})">`
      + `<g transform="scale(${sx},${sy})">`
      + inner
      + `</g></g></g>`,
    );
  }

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" `
    + `width="${split.fullW}" height="${split.fullH}" viewBox="0 0 ${split.fullW} ${split.fullH}">\n`
    + `<!-- complex 2x2 merge overlap=${split.overlapPx}px -->\n`
    + parts.join('\n')
    + `\n</svg>\n`
  );
}

/** Run async tasks with a concurrency limit. */
export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}
