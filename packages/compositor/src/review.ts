import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildAugmentedEnv, resolveFfmpegBin, type Timeline } from '@local-montage/shared';
import { runFfmpeg } from './ffmpeg.js';
import { computeTimelineLayout } from './versioning.js';

export type DraftReview = { reportPath: string; sheets: string[]; findingCount: number };
type Finding = { clipId: string; kind: 'near-black' | 'near-white' | 'abrupt-change' | 'missing'; first: number; last: number };

// One decode, independent of shot count. Keep only the previous thumbnail and review samples.
export async function reviewDraft(mp4: string, timeline: Timeline): Promise<DraftReview> {
  const dir = path.join(path.dirname(mp4), 'review');
  fs.mkdirSync(dir, { recursive: true });
  const { fps, width, height } = timeline.project;
  const scale = 256 / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const bytes = w * h * 3;
  const { videoIntervals } = computeTimelineLayout(timeline);
  const shots = videoIntervals.map(({ clipId, startSec, endSec }, i) => {
    // Split dissolves at their midpoint so each frame has one owner.
    const start = Math.round((startSec + (videoIntervals[i-1]?.endSec ?? startSec)) * fps / 2);
    const end = Math.round((endSec + (videoIntervals[i+1]?.startSec ?? endSec)) * fps / 2);
    return { clipId, start, end, sheet: Math.floor(i / 5), row: i % 5, frames: [] as number[] };
  });
  const findings: Finding[] = [];
  const samples = new Map<number, Buffer>();
  const bin = resolveFfmpegBin();
  if (!bin) throw new Error('FFmpeg required for draft review');
  const child = spawn(bin, ['-v', 'error', '-nostdin', '-i', mp4, '-an', '-vf',
    'scale=' + w + ':' + h + ':flags=area', '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { env: buildAugmentedEnv(), windowsHide: true });
  let error = '';
  child.stderr.on('data', data => { error = (error + data).slice(-2048); });
  const done = new Promise<number | null>(resolve => {
    child.on('error', e => { error = e.message; resolve(null); });
    child.on('close', resolve);
  });
  let pending = Buffer.alloc(0);
  let previous: Buffer | undefined;
  let index = 0;
  let n = 0;
  for await (const data of child.stdout) {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= bytes) {
      const frame = pending.subarray(0, bytes);
      pending = pending.subarray(bytes);
      while (index + 1 < shots.length && n >= shots[index].end) index++;
      const shot = shots[index];
      if (n === shot.start || n === Math.floor((shot.start + shot.end) / 2) || n === shot.end - 1) {
        samples.set(n, Buffer.from(frame));
      }
      // Sample RGB triplets on a sparse grid. Ignore normal edits between shots.
      let dark = 0, light = 0, delta = 0, count = 0;
      for (let j = 0; j < bytes; j += 39) {
        count++;
        if (Math.max(frame[j], frame[j+1], frame[j+2]) < 10) dark++;
        if (Math.min(frame[j], frame[j+1], frame[j+2]) > 245) light++;
        if (previous) for (let k = j; k < j+3; k++) delta += Math.abs(frame[k] - previous[k]);
      }
      const kind = dark > count * 0.99 ? 'near-black' : light > count * 0.99 ? 'near-white'
        : n > shot.start && delta > 3 * count * 65 ? 'abrupt-change' : undefined;
      if (kind) {
        const last = findings.at(-1);
        if (last?.kind === kind && last.clipId === shot.clipId && last.last === n-1) last.last = n;
        else findings.push({ clipId: shot.clipId, kind, first: n, last: n });
      }
      previous = frame;
      n++;
    }
  }
  if (await done !== 0 || !n || pending.length) throw new Error('Draft decode failed: ' + error);
  samples.set(n-1, previous!);
  const sheets: string[] = [];
  for (let i = 0; i < shots.length; i += 5) {
    const page = shots.slice(i, i+5);
    const pixels: Buffer[] = [];
    for (const shot of page) {
      const end = Math.min(shot.end, n);
      if (end <= shot.start) {
        findings.push({ clipId: shot.clipId, kind: 'missing', first: shot.start, last: shot.start });
        pixels.push(Buffer.alloc(bytes * 3));
        continue;
      }
      const mid = Math.floor((shot.start + shot.end) / 2);
      shot.frames = [shot.start, Math.min(mid, end-1), end-1];
      for (const f of shot.frames) pixels.push(samples.get(f)!);
    }
    const file = path.join(dir, 'shots-' + (sheets.length + 1) + '.png');
    const raw = file + '.rgb';
    fs.writeFileSync(raw, Buffer.concat(pixels));
    try {
      await runFfmpeg(['-y', '-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', w+'x'+h,
        '-i', raw, '-vf', 'tile=3x'+page.length+':padding=3:color=0x333333', '-frames:v', '1', file]);
    } finally {
      fs.rmSync(raw, { force: true });
    }
    sheets.push(file);
  }
  const reportPath = path.join(dir, 'review.json');
  fs.writeFileSync(reportPath, JSON.stringify({ fps, decodedFrames: n, sheets: sheets.map(p => path.basename(p)), shots, findings }, null, 2));
  return { reportPath, sheets, findingCount: findings.length };
}
