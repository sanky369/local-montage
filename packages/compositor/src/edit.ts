import { runFfmpeg, probeMedia } from './ffmpeg.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  TimelineSchema,
  StorySchema,
  planStory,
  type Timeline,
  type Story,
  type Line,
} from '@local-montage/shared';
import { computeTimelineLayout } from './versioning.js';
import { captionLine } from './captions.js';

export function readEdit(dir: string) {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  return resolveEdit(
    TimelineSchema.parse(read('timeline.json')),
    fs.existsSync(path.join(dir, 'story.json')) ? StorySchema.parse(read('story.json')) : undefined,
  );
}
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export function fileDigest(p: string) {
  const hash = createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, count));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
export function mediaPath(dir: string, file: string) {
  const p = path.resolve(dir, file);
  const rel = path.relative(dir, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.isAbsolute(file))
    throw Error('Expected project-relative audio: ' + file);
  return p;
}
export async function checkRecording(dir: string, line: Line) {
  const p = mediaPath(dir, line.filePath);
  if (fileDigest(p) !== line.sha256) throw Error('Recording changed. Realign ' + line.id);
  const probe = await probeMedia(p);
  if (!probe.hasAudio || Math.abs(probe.durationSec - line.durationSec) > 0.01)
    throw Error('Voice duration mismatch: ' + line.id);
  const { stderr } = await runFfmpeg([
    '-nostdin',
    '-hide_banner',
    '-i',
    p,
    '-af',
    'volumedetect',
    '-vn',
    '-f',
    'null',
    '-',
  ]);
  const peak = /max_volume:\s*([-\d.]+) dB/.exec(stderr);
  if (!peak || Number(peak[1]) <= -90) throw Error('Silent narration: ' + line.id);
}
const stamp = (sec: number) => new Date(Math.round(sec * 1000)).toISOString().slice(11, 23);
export type LocalEvent = {
  id: string;
  frame: number;
  sec: number;
  values?: Record<string, { value: number; units?: string }>;
};
export type Edit = ReturnType<typeof resolveEdit>;
/**
 * Events in the clock of the file being rendered. `edit.events` counts from the visible start of a shot,
 * but a trimmed shot starts part-way through its scene and an overlay has its own zero.
 */
export function sceneEvents(
  { timeline, shots, events }: Edit,
  id: string,
  track: 'video' | 'overlay' = timeline.tracks.video.some((v) => v.id === id) ? 'video' : 'overlay',
): LocalEvent[] | undefined {
  const { fps } = timeline.project;
  if (track === 'video') {
    const clip = timeline.tracks.video.find((v) => v.id === id);
    // Manim always renders its scene from the start.
    const trim = clip?.type === 'manim' ? 0 : (clip?.inSec ?? 0);
    if (!trim) return events[id];
    return events[id]?.map((e) => ({ ...e, frame: e.frame + Math.round(trim * fps), sec: e.sec + trim }));
  }
  const overlay = timeline.tracks.overlays.find((o) => o.id === id);
  if (!overlay) return undefined;
  const visible = shots
    .flatMap((s) =>
      (events[s.clipId] ?? []).map((e) => {
        const sec = Math.round(((s.startFrame + e.frame) / fps - overlay.startSec) * 1e6) / 1e6;
        return { ...e, frame: Math.round(sec * fps), sec };
      }),
    )
    .filter((e) => e.sec >= 0 && e.sec < overlay.durationSec);
  return visible.length ? visible : undefined;
}
export function resolveEdit(input: Timeline, story?: Story) {
  const t = structuredClone(input);
  const { fps, audioSampleRate } = t.project;
  const script = t.script;
  const warnings: string[] = [];
  const frame = (sec: number) => Math.round(sec * fps);
  const clips = t.tracks.video;
  const lines = new Map<string, Line>();
  const byShot = new Set<string>();
  for (const line of script?.lines ?? []) {
    const shot = clips.find((v) => v.id === line.shot);
    if (!line.filePath.trim()) throw Error('Missing voice asset ' + line.id);
    if (!shot || lines.has(line.id) || byShot.has(line.shot))
      throw Error('Expected unique line and shot: ' + line.id);
    if (t.tracks.audio.some((a) => a.id === line.id)) throw Error('Duplicate voice ID ' + line.id);
    const ids = new Set<string>();
    let cursor = 0;
    for (const w of line.words) {
      if (ids.has(w.id) || w.start < cursor - 1e-6 || w.end <= w.start || w.end > line.durationSec + 0.001)
        throw Error('Invalid word range or duplicate: ' + line.id + '/' + w.id);
      if ((w.confidence ?? 1) < 0.8) warnings.push('Check alignment ' + line.id + '/' + w.id);
      cursor = w.end;
      ids.add(w.id);
    }
    if (
      line.text.trim().replace(/\s+/g, '') !==
      line.words
        .map((w) => w.word)
        .join('')
        .replace(/\s+/g, '')
    )
      warnings.push('Check transcript normalization for ' + line.id);
    const required = line.leadFrames + Math.ceil(line.durationSec * fps - 1e-6) + line.tailFrames;
    if (line.fit === 'locked' && required > frame(shot.durationSec))
      throw Error('Locked shot too short: ' + shot.id);
    shot.durationSec = (line.fit === 'exact' ? required : Math.max(frame(shot.durationSec), required)) / fps;
    lines.set(line.id, line);
    byShot.add(line.shot);
  }
  if (story) {
    const plan = planStory(t, story);
    warnings.push(...plan.warnings);
    if (plan.video.some((v, i) => v.id !== clips[i].id)) {
      warnings.push('Story reordered picture. Check absolute audio, overlays and incoming transitions.');
      if (plan.video[0]?.transitionIn)
        warnings.push('Incoming transition ignored on first shot ' + plan.video[0].id);
    }
    t.tracks.video = plan.video;
  }
  if (script)
    for (const v of t.tracks.video) {
      v.durationSec = Math.round(v.durationSec * fps) / fps;
      if (v.durationSec <= 0) throw Error('Empty shot ' + v.id);
    }
  const layout = computeTimelineLayout(t);
  if (script && Math.abs(layout.totalDurationSec * fps - frame(layout.totalDurationSec)) > 1e-6)
    warnings.push('Transition overlap falls between frames. Check transition handles.');
  if (script) {
    const targets = new Set(script.bindings.map((b) => b.track + '/' + b.id));
    for (const [track, items] of [
      ['overlay', t.tracks.overlays],
      ['audio', t.tracks.audio],
      ['cue', t.cues],
    ] as const)
      for (const item of items)
        if (!targets.has(track + '/' + item.id))
          warnings.push('Absolute ' + track + ' ' + item.id + ' remains at ' + item.startSec + 's');
  }
  const shots = layout.videoIntervals.map((v) => ({
    ...v,
    startFrame: frame(v.startSec),
    endFrame: frame(v.endSec),
  }));
  const shotFor = (id: string) => {
    const s = shots.find((v) => v.clipId === id);
    if (!s) throw Error('Unknown shot ' + id);
    return s;
  };
  for (const r of script?.reviewRegions ?? []) {
    const s = shotFor(r.shot);
    const [x, y, w, h] = r.box;
    if (
      x + w > 1.000001 ||
      y + h > 1.000001 ||
      (r.last ?? r.first) < r.first ||
      (r.last ?? r.first) >= s.endFrame - s.startFrame
    )
      throw Error('Invalid review region ' + r.entity + ' in ' + r.shot);
  }
  const computed = new Map<string, number>();
  const seenClaims = new Set<string>();
  for (const [i, shot] of shots.entries()) {
    for (const current of script?.continuity?.filter((x) => x.shot === shot.clipId) ?? []) {
      if (!i || current.intentional) continue;
      const prev = script?.continuity?.find((x) => x.shot === shots[i - 1].clipId && x.entity === current.entity);
      if (!prev) continue;
      for (const field of ['direction', 'eyeline', 'state', 'light', 'size'] as const) {
        if (prev[field] === undefined || current[field] === undefined) continue;
        if (
          field === 'size'
            ? Math.abs(Math.log(current.size! / prev.size!)) > Math.log(1.5)
            : current[field] !== prev[field]
        )
          warnings.push('Continuity ' + field + ' ' + current.entity + ' at ' + shot.clipId);
      }
    }
  }
  for (const c of script?.continuity ?? []) shotFor(c.shot);
  for (const claim of script?.claims ?? []) {
    if (seenClaims.has(claim.id)) throw Error('Duplicate claim ' + claim.id);
    seenClaims.add(claim.id);
    shotFor(claim.shot);
    const c = claim.calculation;
    if (!c) continue;
    const total = c.inputs.reduce((a, b) => a + b, 0);
    if (c.op === 'ratio' && (c.inputs.length !== 2 || !c.inputs[1]))
      throw Error('Invalid denominator or ratio inputs ' + claim.id);
    const raw =
      c.op === 'ratio'
        ? c.inputs[0] / c.inputs[1]
        : c.op === 'product'
          ? c.inputs.reduce((a, b) => a * b, 1)
          : c.op === 'mean'
            ? total / c.inputs.length
            : total;
    const value = c.decimals === undefined ? raw : Number(raw.toFixed(c.decimals));
    computed.set(claim.id, value);
    if (!Number.isFinite(value) || Math.abs(value - c.expected) > c.tolerance)
      throw Error('Claim ' + claim.id + ' expected ' + c.expected + ', calculated ' + value);
  }
  const captions: { line: string; text: string; start: number; end: number }[] = [];
  const chapters: { title: string; frame: number }[] = [];
  const words: {
    line: string;
    id: string;
    word: string;
    start: number;
    end: number;
    sample: number;
    frame: number;
  }[] = [];
  const events: Record<string, LocalEvent[]> = Object.create(null);
  const bindings = new Set<string>();
  for (const b of script?.bindings ?? []) {
    const key = b.track + '/' + b.id;
    if (bindings.has(key)) throw Error('Duplicate binding ' + key);
    bindings.add(key);
    const locate = (a: typeof b.anchor, shotEdge: 'startFrame' | 'endFrame') => {
      if (a.kind === 'absolute') return { frame: a.frame };
      if (a.kind === 'shot') return { frame: shotFor(a.shot)[shotEdge], owner: a.shot };
      const l = lines.get(a.line),
        w = l?.words.find((w) => w.id === a.word);
      if (!w || !l) throw Error('Missing word ' + a.line + '/' + a.word + ' for ' + key);
      return { frame: shotFor(l.shot).startFrame + l.leadFrames + frame(w[a.edge]), owner: l.shot };
    };
    const { frame: anchored, owner }: { frame: number; owner?: string } = locate(b.anchor, 'startFrame');
    const f = anchored + b.offsetFrames;
    if (b.until && b.track !== 'overlay') throw Error('Only overlays can use until: ' + key);
    if (b.lockFrame !== undefined && b.lockFrame !== f)
      throw Error(
        'Locked ' +
          key +
          ' would move from ' +
          b.lockFrame +
          ' to ' +
          f +
          '. To keep the lock, plan offsetFrames=' +
          (b.offsetFrames + b.lockFrame - f),
      );
    if (f < 0 || f >= frame(layout.totalDurationSec)) throw Error('Outside cut: ' + key);
    if (b.track === 'chapter') {
      chapters.push({ title: b.label ?? b.id, frame: f });
      continue;
    }
    if (b.track === 'event') {
      if (!owner) throw Error('Local event needs shot or word: ' + key);
      const s = shotFor(owner);
      if (f < s.startFrame || f >= s.endFrame) throw Error('Event outside ' + owner + ': ' + b.id);
      (events[owner] ??= []).push({ id: b.id, frame: f - s.startFrame, sec: (f - s.startFrame) / fps });
      continue;
    }
    const items = b.track === 'overlay' ? t.tracks.overlays : b.track === 'audio' ? t.tracks.audio : t.cues;
    const item = items.find((x) => x.id === b.id);
    if (!item) throw Error('Missing target ' + key);
    item.startSec = f / fps;
    if (b.until) {
      const end = locate(b.until, 'endFrame').frame + b.untilOffsetFrames;
      if (end <= f) throw Error('Overlay ends before it starts: ' + key);
      item.durationSec = (end - f) / fps;
    } else if (b.track === 'overlay' && owner) {
      const s = shotFor(owner);
      const authored = input.tracks.video.find((v) => v.id === owner)!;
      const end = f + frame(item.durationSec!);
      if (end - s.startFrame >= frame(authored.durationSec) && end < s.endFrame)
        warnings.push(
          'Overlay ' + b.id + ' ends ' + (s.endFrame - end) + ' frames before shot ' + owner +
            ', which it used to cover. Bind its end with until.',
        );
    }
    if (f + frame(item.durationSec ?? 0) > frame(layout.totalDurationSec)) throw Error('Truncated ' + key);
  }
  let previousEnd = 0;
  for (const s of shots) {
    const l = script?.lines.find((l) => l.shot === s.clipId);
    if (!l) continue;
    const start = (s.startFrame + l.leadFrames) / fps;
    if (start < previousEnd - 1e-6) throw Error('Overlapping narration at ' + l.id + '. Add transition handles.');
    previousEnd = start + l.durationSec;
    t.tracks.audio.push({
      id: l.id,
      type: 'voice',
      filePath: l.filePath,
      startSec: start,
      durationSec: l.durationSec,
      volumeDb: 0,
      fadeInSec: 0,
      fadeOutSec: 0,
    });
    if (l.chapter) chapters.push({ title: l.chapter, frame: s.startFrame });
    captions.push(...captionLine(l, start, script!.locale));
    l.words.forEach((w) => {
      const time = start + w.start;
      words.push({
        line: l.id,
        id: w.id,
        word: w.word,
        start: time,
        end: start + w.end,
        sample: Math.round(time * audioSampleRate),
        frame: frame(time),
      });
    });
  }
  // Leave each caption up long enough to read, without touching the next one.
  captions.forEach((c, i) => {
    c.end = Math.max(c.end, Math.min(c.start + 1, captions[i + 1]?.start ?? layout.totalDurationSec));
  });
  if (script) {
    for (const a of [...t.tracks.audio, ...t.cues]) {
      if (a.type !== 'voice') continue;
      if (a.startSec + (a.durationSec ?? 0) > layout.totalDurationSec + 1 / fps)
        throw Error('Truncated voice ' + a.id);
      for (const l of lines.values()) {
        const voice = t.tracks.audio.find((x) => x.id === l.id)!;
        if (
          a !== voice &&
          a.startSec < voice.startSec + l.durationSec - 1e-6 &&
          a.startSec + (a.durationSec ?? Infinity) > voice.startSec + 1e-6
        )
          throw Error('Voice collision: ' + a.id + ' / ' + l.id);
      }
    }
  }
  for (const claim of script?.claims ?? []) {
    if (!claim.event) continue;
    const event = events[claim.shot]?.find((e) => e.id === claim.event);
    if (!event) throw Error('Missing claim event ' + claim.id);
    if (computed.has(claim.id))
      (event.values ??= Object.create(null))[claim.id] = { value: computed.get(claim.id)!, units: claim.units };
  }
  chapters.sort((a, b) => a.frame - b.frame);
  return {
    version: 1,
    timeline: t,
    shots,
    events,
    words,
    captions,
    chapters,
    warnings,
    totalDurationSec: layout.totalDurationSec,
  };
}
export function writeEdit(dir: string, edit: Edit) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'edit.json'), JSON.stringify(edit, null, 2));
  if (!edit.timeline.script) return;
  const locale = edit.timeline.script.locale;
  const time = (c: Edit['captions'][number]) => stamp(c.start) + ' --> ' + stamp(c.end);
  // Entities belong to WebVTT only. SRT players and FFmpeg would show them as typed.
  const vtt = edit.captions.map((c) => time(c) + '\n' + c.text.replace(/&/g, '&amp;').replace(/</g, '&lt;'));
  const srt = edit.captions.map((c, i) => i + 1 + '\n' + time(c).replaceAll('.', ',') + '\n' + c.text);
  fs.writeFileSync(path.join(dir, locale + '.vtt'), 'WEBVTT\n\n' + vtt.join('\n\n') + '\n');
  fs.writeFileSync(path.join(dir, locale + '.srt'), srt.join('\n\n') + '\n');
  fs.writeFileSync(
    path.join(dir, 'chapters.txt'),
    edit.chapters.map((c) => stamp(c.frame / edit.timeline.project.fps).slice(0, 8) + ' ' + c.title).join('\n'),
  );
}
