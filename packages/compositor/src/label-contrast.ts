import fs from 'node:fs';
import { overlayMatte, probeMedia, runFfmpeg, type ResolvedOverlayInput } from './ffmpeg.js';

export type LabelOverlays = {
  overlays: ResolvedOverlayInput[];
  designSize?: { width: number; height: number };
};
type Region = { box: [number, number, number, number]; from: number; to: number; minContrast: number };

const linear = Array.from({ length: 256 }, (_, n) =>
  n <= 10 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4,
);
/** A label is hard to read once this share of the picture next to its glyphs is too close in brightness. */
const CLASH = 0.15;
/** Above this share of its own bounds, the opaque area is a backing plate and not bare lettering. */
const PLATE = 0.6;

/** Share of the picture around the glyphs that is too similar to them, or null when there are none to judge. */
function clash(frame: Buffer, matte: Buffer, width: number, height: number, region: Region): number | null {
  const [x, y, w, h] = region.box;
  const left = Math.floor(x * width),
    top = Math.floor(y * height);
  const right = Math.min(width, Math.ceil((x + w) * width)),
    bottom = Math.min(height, Math.ceil((y + h) * height));
  let strongest = 0;
  for (let row = top; row < bottom; row++)
    for (let col = left; col < right; col++) strongest = Math.max(strongest, matte[row * width + col]);
  if (strongest < 64) return null;
  // Relative to the strongest pixel, so labels that are fading or thin still count.
  const ink = (row: number, col: number) =>
    row >= top && row < bottom && col >= left && col < right && matte[row * width + col] > strongest * 0.6;
  let count = 0,
    x0 = right,
    x1 = left,
    y0 = bottom,
    y1 = top;
  for (let row = top; row < bottom; row++)
    for (let col = left; col < right; col++)
      if (ink(row, col)) {
        count++;
        x0 = Math.min(x0, col);
        x1 = Math.max(x1, col);
        y0 = Math.min(y0, row);
        y1 = Math.max(y1, row);
      }
  if (count / ((x1 - x0 + 1) * (y1 - y0 + 1)) > PLATE) return null;

  const reach = Math.max(3, Math.round(Math.min(width, height) / 90));
  const near: [number, number, number][] = [];
  for (let dy = -reach; dy <= reach; dy++)
    for (let dx = -reach; dx <= reach; dx++) near.push([dy, dx, Math.hypot(dy, dx)]);
  near.sort((a, b) => a[2] - b[2]);
  const luminance = (row: number, col: number) => {
    const i = 3 * (row * width + col);
    return 0.2126 * linear[frame[i]] + 0.7152 * linear[frame[i + 1]] + 0.0722 * linear[frame[i + 2]];
  };
  let around = 0,
    similar = 0;
  for (let row = Math.max(0, y0 - reach); row <= Math.min(height - 1, y1 + reach); row++)
    for (let col = Math.max(0, x0 - reach); col <= Math.min(width - 1, x1 + reach); col++) {
      const hit = near.find(([dy, dx]) => ink(row + dy, col + dx));
      // Skip the glyph and its soft edge, where text and picture are already mixed.
      if (!hit || hit[2] < 1.5) continue;
      const a = luminance(row, col),
        b = luminance(row + hit[0], col + hit[1]);
      around++;
      if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < region.minContrast) similar++;
    }
  return around ? similar / around : null;
}

/**
 * Compare overlay lettering with the picture directly around it, at three moments of the region.
 * Returns the affected frames, or null when it is readable or is drawn inside the shot itself.
 */
export async function findLabelClash(
  mp4: string,
  fps: number,
  region: Region,
  { overlays, designSize }: LabelOverlays,
  tempPath: string,
): Promise<{ first: number; last: number; share: number } | null> {
  const { width, height } = await probeMedia(mp4);
  if (!width || !height) throw Error('Draft has no picture');
  const frames = [
    ...new Set([1, 3, 5].map((n) => region.from + Math.floor(((region.to - region.from) * n) / 6))),
  ];
  const results = await Promise.all(
    frames.map(async (n) => {
      const file = tempPath + '-' + n;
      const matte = await overlayMatte({
        overlays,
        designSize,
        width,
        height,
        sec: n / fps,
        tempPath: file + '.matte',
      });
      if (!matte) return { n, share: 0 };
      try {
        await runFfmpeg([
          '-y',
          '-v',
          'error',
          '-ss',
          Math.max(0, (n - 0.5) / fps).toFixed(4),
          '-i',
          mp4,
          '-frames:v',
          '1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          file + '.rgb',
        ]);
        return { n, share: clash(fs.readFileSync(file + '.rgb'), matte, width, height, region) ?? 0 };
      } finally {
        fs.rmSync(file + '.rgb', { force: true });
      }
    }),
  );
  const bad = results.filter((r) => r.share > CLASH);
  if (!bad.length) return null;
  return { first: bad[0].n, last: bad.at(-1)!.n, share: Math.max(...bad.map((r) => r.share)) };
}
