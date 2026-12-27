import { audienceRetention } from '../packages/mcp-server/src/tools/analytics.js';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { REPO_ROOT, TimelineSchema } from '@local-montage/shared';
import {
  alignmentWords,
  compileTimelineToMp4,
  runFfmpeg,
  probeMedia,
  checkRecording,
  fileDigest,
  resolveEdit,
} from '@local-montage/compositor';
import { reviewDraft } from '../packages/compositor/src/review.js';
const dir = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'quality-'));
const file = (name: string) => path.join(dir, name);
try {
  const chars = [...'One one.'];
  const words = alignmentWords({
    characters: chars,
    character_start_times_seconds: chars.map((_, i) => i * 0.1),
    character_end_times_seconds: chars.map((_, i) => (i + 1) * 0.1),
  });
  assert.deepEqual(
    words.map((w) => w.word),
    ['One', 'one.'],
  );
  assert.equal(words[1].start, 0.4);
  await runFfmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', file('silent.wav')]);
  const voice = {
    id: 'voice',
    filePath: 'silent.wav',
    shot: 'base',
    durationSec: 1,
    leadFrames: 0,
    tailFrames: 0,
    fit: 'extend' as const,
    sha256: fileDigest(file('silent.wav')),
    text: 'One one.',
    words: words.map((w, i) => ({ ...w, id: 'w' + i })),
  };
  await assert.rejects(checkRecording(dir, voice), /Silent narration/);
  await assert.rejects(checkRecording(dir, { ...voice, sha256: '0'.repeat(64) }), /Realign/);
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=blue:s=640x360', '-frames:v', '1', file('base.png')]);
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=yellow:s=40x40', '-frames:v', '1', file('label.png')]);
  const project = { slug: 'test', title: 'QA', fps: 24, width: 640, height: 360 };
  const t = TimelineSchema.parse({
    project,
    tracks: { video: [{ id: 'base', type: 'image', sourcePath: 'base.png', durationSec: 3 }] },
    script: {
      lines: [],
      reviewRegions: ['label', 'hold', 'subject'].map((kind) => ({
        kind,
        entity: kind,
        shot: 'base',
        box: [0.5, 0.5, 0.1, 0.1],
      })),
    },
  });
  const query = { videoId: 'abcdefghijk', startDate: '2025-01-01', endDate: '2025-01-10' };
  const buckets = await audienceRetention(query, 'mock', async (url, options) => {
    assert(String(url).includes('youtubeanalytics.googleapis.com/v2/reports'));
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer mock');
    return Response.json({
      columnHeaders: [{ name: 'elapsedVideoTimeRatio' }, { name: 'audienceWatchRatio' }],
      rows: [
        [0.01, 1.3],
        [0.02, 0.85],
      ],
    });
  });
  assert.deepEqual(buckets[1], { from: 0.01, to: 0.02, ratio: 0.85 });
  const localized = TimelineSchema.parse({
    ...t,
    script: {
      locale: 'ja',
      lines: [
        {
          ...voice,
          text: '数える',
          words: [
            { id: 'a', word: '数', start: 0, end: 0.2, confidence: 0.5 },
            { id: 'b', word: 'える', start: 0.2, end: 0.6 },
          ],
        },
      ],
      bindings: [{ track: 'event', id: 'value', anchor: { kind: 'shot', shot: 'base' } }],
      claims: [
        {
          id: 'part',
          shot: 'base',
          event: 'value',
          source: 'illustration',
          statement: 'One third',
          calculation: { op: 'ratio', inputs: [1, 3], decimals: 2, expected: 0.33 },
        },
      ],
    },
  });
  const checked = resolveEdit(localized);
  assert.equal(checked.events.base[0].values?.part.value, 0.33);
  assert.equal(checked.captions[0].text, '数える');
  assert(checked.warnings.some((x) => x.includes('alignment')));
  localized.script!.claims[0].calculation!.inputs[1] = 0;
  assert.throws(() => resolveEdit(localized), /denominator/);
  resolveEdit(t);
  const outPath = file('test.mov');
  await compileTimelineToMp4({
    ...project,
    profile: 'prores',
    stemDir: dir,
    outPath,
    videos: [{ id: 'base', type: 'image', filePath: file('base.png'), durationSec: 3 }],
    overlays: [
      {
        id: 'l',
        type: 'image',
        filePath: file('label.png'),
        startSec: 0,
        durationSec: 2,
        x: 30,
        y: 30,
        opacity: 1,
      },
    ],
    audios: [
      {
        id: 's',
        type: 'sfx',
        filePath: file('silent.wav'),
        startSec: 0,
        volumeDb: 0,
        fadeInSec: 0,
        fadeOutSec: 0,
      },
    ],
    audioSampleRate: 48000,
  });
  assert.equal((await probeMedia(file('sfx.wav'))).durationSec, 3);
  const { reportPath } = await reviewDraft(outPath, t);
  const qa = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.deepEqual(qa.advisories.map((a: any) => a.kind).sort(), ['still-subject', 'weak-contrast']);
  console.log(
    'PASS alignment, stale and silent voice, composited master, stem duration, hold exception, subject and label review',
  );
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
