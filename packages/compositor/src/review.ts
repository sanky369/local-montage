import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildAugmentedEnv, resolveFfmpegBin, type Timeline } from '@local-montage/shared';
import { runFfmpeg } from './ffmpeg.js';
import { computeTimelineLayout } from './versioning.js';
import { findLabelClash, type LabelOverlays } from './label-contrast.js';

export type DraftReview = { reportPath: string; sheets: string[]; findingCount: number };
type Finding = {
  clipId: string;
  kind: 'near-black' | 'near-white' | 'abrupt-change' | 'missing';
  first: number;
  last: number;
};

// One decode, independent of shot count. Keep only the previous thumbnail and review samples.
export async function reviewDraft(
  mp4: string,
  timeline: Timeline,
  composite?: LabelOverlays,
): Promise<DraftReview> {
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
    const start = Math.round(((startSec + (videoIntervals[i - 1]?.endSec ?? startSec)) * fps) / 2);
    const end = Math.round(((endSec + (videoIntervals[i + 1]?.startSec ?? endSec)) * fps) / 2);
    return { clipId, start, end, sheet: Math.floor(i / 5), row: i % 5, frames: [] as number[] };
  });
  const findings: Finding[] = [];
  const holds: { clipId: string; first: number; last: number }[] = [];
  let quietStart = 0;
  const advisories: { clipId: string; kind: string; first: number; last: number; detail: string }[] = [];
  const firstVoice = timeline.tracks.audio
    .filter((a) => a.type === 'voice')
    .sort((a, b) => a.startSec - b.startSec)[0];
  if (firstVoice && firstVoice.startSec >= 3)
    advisories.push({
      clipId: shots[0].clipId,
      kind: 'opening',
      first: 0,
      last: Math.round(firstVoice.startSec * fps) - 1,
      detail: 'Compare this introduction with an earlier spoken question.',
    });
  const regions = (timeline.script?.reviewRegions ?? []).map((r) => {
    const interval = videoIntervals.find((v) => v.clipId === r.shot)!;
    const start = Math.round(interval.startSec * fps);
    return {
      ...r,
      from: start + r.first,
      to: r.last === undefined ? Math.round(interval.endSec * fps) - 1 : start + r.last,
    };
  });
  const linear = Array.from({ length: 256 }, (_, n) =>
    n <= 10 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4,
  );
  const lastWarning = new Map<string, (typeof advisories)[number]>();
  function warn(clipId: string, entity: string, kind: string, first: number, detail: string) {
    const key = [clipId, entity, kind].join('/');
    const prior = lastWarning.get(key);
    if (prior && prior.last === first - 1) {
      prior.last = first;
      return prior;
    }
    const a = { clipId, entity, kind, first, last: first, detail };
    advisories.push(a);
    lastWarning.set(key, a);
    return a;
  }
  const samples = new Map<number, Buffer>();
  const bin = resolveFfmpegBin();
  if (!bin) throw new Error('FFmpeg required for draft review');
  const child = spawn(
    bin,
    [
      '-v',
      'error',
      '-nostdin',
      '-i',
      mp4,
      '-an',
      '-vf',
      'scale=' + w + ':' + h + ':flags=area',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-',
    ],
    { env: buildAugmentedEnv(), windowsHide: true },
  );
  let error = '';
  child.stderr.on('data', (data) => {
    error = (error + data).slice(-2048);
  });
  const done = new Promise<number | null>((resolve) => {
    child.on('error', (e) => {
      error = e.message;
      resolve(null);
    });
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
      let active = 0,
        dark = 0,
        light = 0,
        delta = 0,
        count = 0;
      for (let j = 0; j < bytes; j += 39) {
        count++;
        if (Math.max(frame[j], frame[j + 1], frame[j + 2]) < 10) dark++;
        if (Math.min(frame[j], frame[j + 1], frame[j + 2]) > 245) light++;
        if (
          previous &&
          Math.abs(frame[j] - previous[j]) +
            Math.abs(frame[j + 1] - previous[j + 1]) +
            Math.abs(frame[j + 2] - previous[j + 2]) >=
            24
        )
          active++;
        if (previous) for (let k = j; k < j + 3; k++) delta += Math.abs(frame[k] - previous[k]);
      }
      const current = regions.filter((r) => r.from <= n && r.to >= n);
      for (const r of current) {
        if (r.kind === 'hold') continue;
        const [x, y, width, height] = r.box;
        let high = 0,
          low = 1,
          change = 0;
        const left = Math.floor(x * w),
          top = Math.floor(y * h);
        const bottom = Math.min(h, Math.ceil((y + height) * h)),
          right = Math.min(w, Math.ceil((x + width) * w));
        for (let row = top; row < bottom; row++)
          for (let col = left; col < right; col++) {
            const j = 3 * (row * w + col);
            const value =
              0.2126 * linear[frame[j]] + 0.7152 * linear[frame[j + 1]] + 0.0722 * linear[frame[j + 2]];
            high = Math.max(high, value);
            low = Math.min(low, value);
            if (
              previous &&
              Math.abs(previous[j] - frame[j]) +
                Math.abs(previous[j + 1] - frame[j + 1]) +
                Math.abs(previous[j + 2] - frame[j + 2]) >=
                24
            )
              change++;
          }
        if (r.kind === 'label' && (high + 0.05) / (low + 0.05) < r.minContrast)
          warn(
            r.shot,
            r.entity,
            'weak-contrast',
            n,
            'Low contrast throughout declared label region. Inspect the composite or add a backing plate.',
          );
        if (r.kind === 'subject' && previous && change === 0 && n > r.from)
          warn(r.shot, r.entity, 'still-subject', n, 'Subject region appears unchanged.');
      }
      if (n === shot.start || active / count > 0.001 || current.some((r) => r.kind === 'hold')) quietStart = n;
      if (n - quietStart >= fps * 2) {
        const prior = holds.at(-1);
        if (prior?.first === quietStart) prior.last = n;
        else holds.push({ clipId: shot.clipId, first: quietStart, last: n });
      }
      const kind =
        dark > count * 0.99
          ? 'near-black'
          : light > count * 0.99
            ? 'near-white'
            : n > shot.start && delta > 3 * count * 65
              ? 'abrupt-change'
              : undefined;
      if (kind) {
        const last = findings.at(-1);
        if (last?.kind === kind && last.clipId === shot.clipId && last.last === n - 1) last.last = n;
        else findings.push({ clipId: shot.clipId, kind, first: n, last: n });
      }
      previous = frame;
      n++;
    }
  }
  if ((await done) !== 0 || !n || pending.length) throw new Error('Draft decode failed: ' + error);
  samples.set(n - 1, previous!);
  const sheets: string[] = [];
  for (let i = 0; i < shots.length; i += 5) {
    const page = shots.slice(i, i + 5);
    const pixels: Buffer[] = [];
    for (const shot of page) {
      const end = Math.min(shot.end, n);
      if (end <= shot.start) {
        findings.push({ clipId: shot.clipId, kind: 'missing', first: shot.start, last: shot.start });
        pixels.push(Buffer.alloc(bytes * 3));
        continue;
      }
      const mid = Math.floor((shot.start + shot.end) / 2);
      shot.frames = [shot.start, Math.min(mid, end - 1), end - 1];
      for (const f of shot.frames) pixels.push(samples.get(f)!);
    }
    const file = path.join(dir, 'shots-' + (sheets.length + 1) + '.png');
    const raw = file + '.rgb';
    fs.writeFileSync(raw, Buffer.concat(pixels));
    try {
      await runFfmpeg([
        '-y',
        '-v',
        'error',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgb24',
        '-video_size',
        w + 'x' + h,
        '-i',
        raw,
        '-vf',
        'tile=3x' + page.length + ':padding=3:color=0x333333',
        '-frames:v',
        '1',
        file,
      ]);
    } finally {
      fs.rmSync(raw, { force: true });
    }
    sheets.push(file);
  }
  // A bright grid behind bright text still spans a wide range, so also look right next to the lettering.
  for (const [i, r] of regions.entries()) {
    if (r.kind !== 'label' || !composite?.overlays.length || lastWarning.has([r.shot, r.entity, 'weak-contrast'].join('/')))
      continue;
    const found = await findLabelClash(mp4, fps, { ...r, to: Math.min(r.to, n - 1) }, composite, path.join(dir, 'label-' + i));
    if (found)
      warn(
        r.shot,
        r.entity,
        'weak-contrast',
        found.first,
        Math.round(found.share * 100) +
          '% of the picture next to the lettering is too close to it in brightness. Add a backing plate or calm the background.',
      ).last = found.last;
  }
  for (const h of holds)
    advisories.push({
      ...h,
      kind: 'low-motion',
      detail:
        'Sparse proxy samples changed little. Inspect subject and narration before shortening a reading hold.',
    });
  for (const line of timeline.script?.lines ?? []) {
    const a = timeline.tracks.audio.find((a) => a.id === line.id)!;
    if (line.text.length / line.durationSec > 22)
      advisories.push({
        clipId: line.shot,
        kind: 'reading-load',
        first: Math.round(a.startSec * fps),
        last: Math.round((a.startSec + line.durationSec) * fps) - 1,
        detail: 'Check caption reading time in ' + timeline.script!.locale,
      });
  }
  const reportPath = path.join(dir, 'review.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        fps,
        decodedFrames: n,
        sheets: sheets.map((p) => path.basename(p)),
        shots,
        findings,
        advisories: advisories.filter((a) => a.kind !== 'still-subject' || a.last - a.first >= fps * 2),
      },
      null,
      2,
    ),
  );
  return { reportPath, sheets, findingCount: findings.length };
}
