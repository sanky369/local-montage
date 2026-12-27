import fs from 'node:fs';
import path from 'node:path';

import assert from 'node:assert/strict';
import { REPO_ROOT, TimelineSchema, newStory } from '@local-montage/shared';
import {
  sharedBlenderClient,
  runFfmpeg,
  runCut,
  deliverCut,
  approveDraft,
  readEdit,
  resolveEdit,
  digest,
  computeShotCacheKey,
  computeTimelineLayout,
} from '@local-montage/compositor';

const dir = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'linked-'));
const file = (name: string) => path.join(dir, name);
const write = (name: string, data: unknown) => fs.writeFileSync(file(name), JSON.stringify(data, null, 2));
const project = { slug: 'linked', title: 'Timing test', width: 1920, height: 1080, fps: 24 };
async function recording(id: string, text: string, durationSec: number) {
  const filePath = id + '.wav';
  const voice = path.join(REPO_ROOT, 'projects/ink_network/assets/vo/george.mp3');
  const [start, length] = id === 'long' ? [41.2, 2.08] : id === 'next' ? [41.2, 0.32] : [42.64, 0.64];
  const input = fs.existsSync(voice)
    ? ['-ss', String(start), '-i', voice]
    : ['-f', 'lavfi', '-i', 'sine=frequency=600:duration=' + length];
  if (id === 'long')
    console.log(
      fs.existsSync(voice) ? 'Using existing spoken arithmetic samples' : 'Using synthetic audio markers',
    );
  await runFfmpeg([
    ...input,
    '-af',
    'atrim=duration=' + length + ',apad',
    '-ar',
    '48000',
    '-t',
    String(durationSec),
    file(filePath),
  ]);
  return { filePath, text, durationSec, sha256: digest(fs.readFileSync(file(filePath))) };
}
try {
  write('project.json', project);
  for (const color of ['blue', 'red', 'lime'])
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=' + color + ':s=' + (color === 'lime' ? '300x150' : '320x180'),
      '-frames:v',
      '1',
      file(color + '.png'),
    ]);
  const a = await recording('short', 'Two.', 1);
  const longer = await recording('long', 'One times two gives two.', 2.5);
  const b = await recording('next', 'One.', 1);
  const voice = { id: 'first', shot: 'a', ...a, words: [{ id: 'result', word: 'Two.', start: 0, end: 0.64 }] };
  const t = TimelineSchema.parse({
    project,
    tracks: {
      video: ['blue', 'red'].map((color, i) => ({
        id: i ? 'b' : 'a',
        type: 'image',
        sourcePath: color + '.png',
        durationSec: 1,
      })),
      overlays: [
        { id: 'logo', type: 'image', sourcePath: 'lime.png', startSec: 0, durationSec: 0.5, x: 'W-w-60', y: 60 },
      ],
      audio: [
        { id: 'fixed', type: 'sfx', filePath: 'short.wav', volumeDb: -80, startSec: 0.25, durationSec: 0.1 },
      ],
    },
    cues: [{ id: 'hit', type: 'sfx', filePath: 'short.wav', volumeDb: -80, durationSec: 0.1 }],
    script: {
      lines: [
        voice,
        {
          id: 'second',
          shot: 'b',
          ...b,
          chapter: 'Second',
          words: [{ id: 'one', word: 'One.', start: 0, end: 0.32 }],
        },
      ],
      bindings: [
        { track: 'overlay', id: 'logo', anchor: { kind: 'word', line: 'second', word: 'one' } },
        { track: 'cue', id: 'hit', anchor: { kind: 'shot', shot: 'b' } },
        { track: 'event', id: 'highlight', anchor: { kind: 'word', line: 'first', word: 'result' } },
        { track: 'event', id: 'pop', anchor: { kind: 'word', line: 'second', word: 'one' }, offsetFrames: 2 },
      ],
    },
  });
  const animated = process.argv.includes('--animated');
  if (animated) {
    fs.writeFileSync(
      file('answer.py'),
      `import bpy
from helpers.staging import event
s=bpy.context.scene
s.world=bpy.data.worlds.new("Studio")
s.world.color=(0.005,0.02,0.09)
bpy.ops.object.camera_add(location=(0,0,6))
s.camera=bpy.context.object
s.camera.data.type="ORTHO"
s.camera.data.ortho_scale=9
bpy.ops.object.text_add()
answer=bpy.context.object
answer.data.body="1"
answer.data.align_x="CENTER"
answer.data.align_y="CENTER"
ink=bpy.data.materials.new("Ink")
ink.use_nodes=True
n=ink.node_tree.nodes.new('ShaderNodeEmission')
n.inputs[0].default_value=(.05,1,.65,1)
ink.node_tree.links.new(n.outputs[0],ink.node_tree.nodes.get("Material Output").inputs[0])
answer.data.materials.append(ink)
f=event(MONTAGE_PARAMS,"pop")
for frame,size in [(f,.001),(f+8,2.8),(f+12,2.4)]:
    answer.scale=(size,)*3
    answer.keyframe_insert("scale",frame=frame)
`,
    );
    Object.assign(t.tracks.video[1], { type: 'blender', sourcePath: 'answer.py', samples: 2 });
  }
  write('timeline.json', t);
  const before = readEdit(dir);
  const first = await runCut({ projectDir: dir });
  const draft = first.manifest!.hash;
  await assert.rejects(deliverCut({ projectDir: dir, cutHash: draft, resolution: '1080p' }), /approval required/i);
  await assert.rejects(runCut({ projectDir: dir, mode: 'final' }), /approval required/i);
  approveDraft(dir, draft, '1080p');
  await assert.rejects(deliverCut({ projectDir: dir, cutHash: draft, resolution: '4k' }), /mismatch/i);
  await assert.rejects(
    deliverCut({ projectDir: dir, cutHash: draft, resolution: '1080p', profile: 'prores' }),
    /mismatch/i,
  );
  Object.assign(t.script!.lines[0], longer, {
    words: [
      { id: 'one', word: 'One', start: 0, end: 0.32 },
      { id: 'times', word: 'times', start: 0.32, end: 0.64 },
      { id: 'two', word: 'two', start: 0.64, end: 0.8 },
      { id: 'gives', word: 'gives', start: 1.04, end: 1.44 },
      { id: 'result', word: 'two.', start: 1.44, end: 2.08 },
    ],
  });
  write('timeline.json', t);
  const after = readEdit(dir);
  assert.equal(after.totalDurationSec - before.totalDurationSec, 1.5);
  assert.equal(after.shots[1].startFrame - before.shots[1].startFrame, 36);
  assert.equal(after.words.at(-1)!.sample - before.words.at(-1)!.sample, 72000);
  assert.equal(after.timeline.tracks.audio.at(-1)!.startSec, 2.5);
  assert.equal(after.timeline.tracks.audio[0].startSec, 0.25);
  assert.equal(after.timeline.tracks.overlays[0].startSec, 2.5);
  assert.equal(after.timeline.cues[0].startSec, 2.5);
  assert.equal(after.chapters[0].frame, 60);
  assert.equal(after.captions.at(-1)!.start, 2.5);
  assert.equal(after.events.a[0].frame, 35);
  const key = (events: unknown) =>
    computeShotCacheKey({
      projectDir: dir,
      shotId: 'b',
      sourcePath: 'red.png',
      mode: 'draft',
      fps: 24,
      width: 1920,
      height: 1080,
      durationSec: 1,
      events,
    });
  assert.equal((await key(before.events.b)).hash, (await key(after.events.b)).hash);
  assert.notEqual((await key(before.events.a)).hash, (await key(after.events.a)).hash);
  const wrong = structuredClone(t);
  wrong.script!.claims.push({
    id: 'sign',
    shot: 'b',
    statement: 'product',
    source: 'fixture',
    calculation: { op: 'product', inputs: [0.5, -2], expected: 1, tolerance: 0 },
  });
  assert.throws(() => resolveEdit(wrong), /calculated -1/);
  const duplicate = structuredClone(t);
  duplicate.tracks.overlays.push(duplicate.tracks.overlays[0]);
  assert.throws(() => TimelineSchema.parse(duplicate), /Duplicate overlays/);
  const locked = structuredClone(t);
  locked.script!.bindings[0].lockFrame = 24;
  assert.throws(() => resolveEdit(locked), /Locked/);
  const missing = structuredClone(t);
  missing.script!.lines[1].words[0].id = 'orphan';
  assert.throws(() => resolveEdit(missing), /Missing word/);
  const second = await runCut({ projectDir: dir });
  if (animated) {
    assert(first.renderedShots.includes('b'));
    assert(second.cachedShots.includes('b'));
    assert(!second.renderedShots.includes('b'));
    console.log('PASS actual Blender animation cache reuse at +36 frames');
  }
  const mix = JSON.parse(fs.readFileSync(path.join(path.dirname(second.mp4Path), 'mix.json'), 'utf8'));
  assert(mix.truePeakDb !== null && mix.truePeakDb > -60);
  assert.match(fs.readFileSync(path.join(path.dirname(second.mp4Path), 'en.vtt'), 'utf8'), /00:00:02\.500 -->/);
  async function pixel(video: string, time: number, width: number, height: number, x: number, y: number) {
    const raw = file('sample.rgb');
    await runFfmpeg([
      '-y',
      '-ss',
      String(time),
      '-i',
      video,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      raw,
    ]);
    const data = fs.readFileSync(raw);
    assert.equal(data.length, width * height * 3);
    return data.subarray((y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  assert((await pixel(first.mp4Path, 1.2, 640, 360, 550, 40))[1] > 150);
  assert((await pixel(second.mp4Path, 1.2, 640, 360, 550, 40))[2] > 150);
  assert((await pixel(second.mp4Path, 2.7, 640, 360, 550, 40))[1] > 150);
  const rms = async (video: string, start: number) => {
    await runFfmpeg([
      '-y',
      '-ss',
      String(start),
      '-i',
      video,
      '-t',
      '0.3',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      's16le',
      file('pcm'),
    ]);
    const buf = fs.readFileSync(file('pcm'));
    let sum = 0;
    for (let i = 0; i < buf.length; i += 2) sum += buf.readInt16LE(i) ** 2;
    return Math.sqrt((sum * 2) / buf.length);
  };
  assert((await rms(first.mp4Path, 1)) > 100);
  assert((await rms(second.mp4Path, 2.15)) < 30);
  assert((await rms(second.mp4Path, 2.5)) > 100);
  console.log(
    'PASS 1.5 s / 36 frames / 72000 samples, decoded voice and logo, events, captions, chapters, locks and approvals',
  );
  // Reverse an incoming fade to reproduce the original delivery length mismatch.
  const r = structuredClone(t);
  delete r.script;
  if (animated) Object.assign(r.tracks.video[1], { type: 'image', sourcePath: 'red.png' });
  r.tracks.video[1].transitionIn = { type: 'fade', durationSec: 0.25 };
  r.tracks.overlays[0].durationSec = 1;
  const story = newStory(r);
  story.shots.reverse();
  write('timeline.json', r);
  write('story.json', story);
  assert.equal(computeTimelineLayout(r).totalDurationSec, 1.75);
  assert.equal(readEdit(dir).totalDurationSec, 2);
  const cut = await runCut({ projectDir: dir });
  approveDraft(dir, cut.manifest!.hash, '4k');
  const out = await deliverCut({ projectDir: dir, cutHash: cut.manifest!.hash, resolution: '4k' });
  assert.equal(out.probe.width, 3840);
  assert.equal(out.probe.durationSec, 2);
  for (const [x, green] of [
    [3100, false],
    [3150, true],
    [3700, true],
    [3750, false],
  ] as const)
    assert.equal((await pixel(out.outPath, 0.3, 3840, 2160, x, 150))[1] > 150, green, 'UHD x=' + x);
  console.log('PASS reordered fade delivered 2 s at UHD with 600 px logo and 120 px margin');
} finally {
  await sharedBlenderClient.shutdown();
  if (process.env.KEEP_LINKED_TEST) console.log(dir);
  else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
