/** Fast checks for linked timing, captions, alignment and the render slot. No renderer needed. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, TimelineSchema } from '@local-montage/shared';
import * as c from '@local-montage/compositor';

const slotFile = process.env.MONTAGE_TEST_SLOT;
if (slotFile) {
  // Contender: wait for each round, then record how long this process owned the slot.
  for (const at of JSON.parse(process.env.MONTAGE_TEST_ROUNDS!) as number[]) {
    await sleep(Math.max(0, at - Date.now()));
    await c.withRenderSlot(
      async () => {
        const start = Date.now();
        await sleep(60);
        fs.appendFileSync(slotFile + '.log', JSON.stringify([at, start, Date.now()]) + '\n');
      },
      () => {},
      slotFile,
    );
  }
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'edit-'));
const failures: string[] = [];
async function check(name: string, test: () => unknown) {
  try {
    await test();
    console.log('PASS', name);
  } catch (e: any) {
    failures.push(name);
    console.log('FAIL', name + ':', String(e.message).split('\n').slice(0, 12).join('\n  '));
  }
}
const project = { slug: 'edit', title: 'Edit', width: 640, height: 360, fps: 24 };
const words = (text: string, step = 0.35) =>
  text.split(' ').map((word, i) => ({ id: 'w' + i, word, start: i * step, end: (i + 1) * step }));
function line(id: string, shot: string, text: string, durationSec: number, w = words(text)) {
  return { id, shot, text, filePath: id + '.wav', sha256: '0'.repeat(64), durationSec, words: w };
}
const shot = (id: string, extra = {}) => ({
  id,
  type: 'image',
  sourcePath: id + '.png',
  durationSec: 2,
  ...extra,
});
const title = { id: 'title', type: 'hyperframes', sourcePath: 'title', startSec: 0, durationSec: 2 };
const cover = { track: 'overlay', id: 'title', anchor: { kind: 'shot', shot: 'a' } };
const spoken = (binding: object, durationSec: number) =>
  TimelineSchema.parse({
    project,
    tracks: { video: [shot('a'), shot('b')], overlays: [title] },
    script: { lines: [line('voice', 'a', 'Hello there.', durationSec)], bindings: [binding] },
  });

try {
  await check('an overlay bound until the end of its shot follows a longer recording', () => {
    const until = { ...cover, until: { kind: 'shot', shot: 'a' } };
    assert.equal(c.resolveEdit(spoken(until, 3.5)).timeline.tracks.overlays[0].durationSec, 3.5);
  });
  await check('an overlay can end on a word', () => {
    const until = { ...cover, until: { kind: 'word', line: 'voice', word: 'w0' } };
    assert.equal(c.resolveEdit(spoken(until, 1)).timeline.tracks.overlays[0].durationSec, 8 / 24);
  });
  await check('an overlay cannot end before it starts', () => {
    const until = { ...cover, offsetFrames: 24, until: { kind: 'word', line: 'voice', word: 'w0' } };
    assert.throws(() => c.resolveEdit(spoken(until, 1)), /ends before it starts/i);
  });
  await check('a covering overlay that no longer covers its shot is reported', () => {
    const { warnings } = c.resolveEdit(spoken(cover, 3.5));
    assert(
      warnings.some((w) => /title.*ends.*before/i.test(w)),
      JSON.stringify(warnings),
    );
  });
  await check('overlays that never covered the shot, or still do, are not reported', () => {
    const short = spoken(cover, 3.5);
    short.tracks.overlays[0].durationSec = 0.5;
    for (const t of [short, spoken(cover, 1)])
      assert.deepEqual(
        c.resolveEdit(t).warnings.filter((w) => /ends/.test(w)),
        [],
      );
  });

  const animated = c.resolveEdit(
    TimelineSchema.parse({
      project,
      tracks: {
        video: [
          shot('a', { type: 'hyperframes', inSec: 2 }),
          shot('b', { type: 'blender', inSec: 1 }),
          shot('m', { type: 'manim', inSec: 1 }),
        ],
        overlays: [{ ...title, startSec: 1, durationSec: 2 }],
      },
      script: {
        lines: [],
        bindings: [
          { track: 'event', id: 'early', anchor: { kind: 'shot', shot: 'a' }, offsetFrames: 12 },
          { track: 'event', id: 'late', anchor: { kind: 'shot', shot: 'a' }, offsetFrames: 36 },
          { track: 'event', id: 'next', anchor: { kind: 'shot', shot: 'b' }, offsetFrames: 6 },
          { track: 'event', id: 'after', anchor: { kind: 'shot', shot: 'm' } },
        ],
      },
    }),
  );
  await check('events in a trimmed shot are sent in scene time', () => {
    assert.deepEqual(c.sceneEvents(animated, 'a'), [
      { id: 'early', frame: 60, sec: 2.5 },
      { id: 'late', frame: 84, sec: 3.5 },
    ]);
    assert.deepEqual(c.sceneEvents(animated, 'b'), [{ id: 'next', frame: 30, sec: 1.25 }]);
    assert.equal(animated.events.a[0].sec, 0.5, 'edit.json stays relative to the visible shot');
  });
  await check('Manim ignores inSec, so its events are not shifted', () => {
    assert.deepEqual(c.sceneEvents(animated, 'm'), [{ id: 'after', frame: 0, sec: 0 }]);
  });
  await check('an overlay receives the events that happen while it is visible', () => {
    assert.deepEqual(c.sceneEvents(animated, 'title'), [
      { id: 'late', frame: 12, sec: 0.5 },
      { id: 'next', frame: 30, sec: 1.25 },
    ]);
  });
  await check('nothing is sent when no event applies', () => {
    assert.equal(c.sceneEvents(c.resolveEdit(spoken(cover, 1)), 'title'), undefined);
  });

  const pizza =
    'Same price. Two twelve-inch pizzas, or one eighteen-inch pizza. Which order gets you more?';
  const captions = (text: string, step = 0.35, extra = {}) => {
    const w = words(text, step);
    return c.resolveEdit(
      TimelineSchema.parse({
        project,
        tracks: { video: [shot('a')] },
        script: { lines: [line('v', 'a', text, w.at(-1)!.end, w)], ...extra },
      }),
    ).captions;
  };
  await check('captions break at punctuation', () => {
    const cues = captions(pizza);
    assert.equal(cues.map((x) => x.text).join(' '), pizza);
    for (const { text } of cues) {
      assert.match(text, /[.,?]$/, JSON.stringify(cues.map((x) => x.text)));
      assert(text.length <= 42, text);
    }
  });
  await check('a cue does not end with the start of the next sentence', () => {
    const cues = captions("You're eating the whole surface. A pizza grows wider and taller at the same time.");
    assert.equal(cues[0].text, "You're eating the whole surface.", JSON.stringify(cues.map((x) => x.text)));
  });
  await check('a long phrase without punctuation is balanced', () => {
    const text = 'the quick brown fox jumps over the lazy dog near the river';
    const cues = captions(text, 0.2);
    assert.equal(cues.map((x) => x.text).join(' '), text);
    assert(cues.length === 2 && cues.every((x) => x.text.length >= 20), JSON.stringify(cues));
  });
  await check('a short cue stays up for a second without running into the next one', () => {
    const [only] = captions('Yes.', 0.3);
    assert.equal(only.end - only.start, 1);
    const w = words('Yes. No.', 0.3).map((x, i) => ({ ...x, start: i * 0.8, end: i * 0.8 + 0.3 }));
    const cues = c.resolveEdit(
      TimelineSchema.parse({
        project,
        tracks: { video: [shot('a')] },
        script: { lines: [line('v', 'a', 'Yes. No.', 1.1, w)] },
      }),
    ).captions;
    for (const [i, x] of cues.entries()) if (cues[i + 1]) assert(x.end <= cues[i + 1].start + 1e-6);
  });
  await check('only WebVTT escapes an ampersand', () => {
    const t = TimelineSchema.parse({
      project,
      tracks: { video: [shot('a')] },
      script: { lines: [line('v', 'a', 'Q&A time.', 1)] },
    });
    c.writeEdit(dir, c.resolveEdit(t));
    assert.match(fs.readFileSync(path.join(dir, 'en.srt'), 'utf8'), /\nQ&A time\.\n/);
    assert.match(fs.readFileSync(path.join(dir, 'en.vtt'), 'utf8'), /\nQ&amp;A time\.\n/);
  });

  const align = (text: string) => {
    const characters = [...text];
    return c.alignmentWords({
      characters,
      character_start_times_seconds: characters.map((_, i) => i * 0.2),
      character_end_times_seconds: characters.map((_, i) => (i + 1) * 0.2),
    });
  };
  await check('Japanese, Chinese and Thai timing is split into words', () => {
    for (const [locale, text] of [
      ['ja', '三角形の面積は底辺と高さの積の半分になります。'],
      ['zh', '三角形的面积等于底乘以高的一半。'],
      ['th', 'พื้นที่ของสามเหลี่ยมเท่ากับครึ่งหนึ่งของฐานคูณสูง'],
    ]) {
      const w = align(text);
      assert(w.length >= 5, locale + ' ' + w.length);
      assert.equal(w.map((x) => x.word).join(''), text);
      assert(
        w.every((x, i) => x.end > x.start && (!i || x.start >= w[i - 1].end - 1e-9)),
        locale,
      );
      assert(!/^[。、]/.test(w.at(-1)!.word), 'closing punctuation belongs to the word before it');
      const t = TimelineSchema.parse({
        project,
        tracks: { video: [shot('a')] },
        script: {
          locale,
          lines: [
            line(
              'v',
              'a',
              text,
              w.at(-1)!.end,
              w.map((x, i) => ({ ...x, id: 'w' + i })),
            ),
          ],
        },
      });
      const cues = c.resolveEdit(t).captions;
      assert.equal(cues.map((x) => x.text).join(''), text);
      assert(
        cues.every((x) => [...x.text].length <= 20),
        JSON.stringify(cues),
      );
    }
  });
  await check('spaced languages still split on spaces', () => {
    assert.deepEqual(
      align("Don't stop: it's 3.5 metres.").map((x) => x.word),
      ["Don't", 'stop:', "it's", '3.5', 'metres.'],
    );
  });

  const slot = path.join(dir, 'slot');
  await check('finishing a render leaves another owner’s lock in place', async () => {
    const other = JSON.stringify({ pid: process.ppid, token: 'other', at: Date.now() });
    await c.withRenderSlot(async () => fs.writeFileSync(slot, other), undefined, slot);
    assert.equal(fs.readFileSync(slot, 'utf8'), other);
    fs.rmSync(slot);
  });
  await check('a lock whose process id now belongs to a newer program is taken over', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
    try {
      fs.writeFileSync(slot, String(child.pid));
      const hourAgo = Date.now() / 1000 - 3600;
      fs.utimesSync(slot, hourAgo, hourAgo);
      assert.equal(await c.withRenderSlot(async () => 'ran', undefined, slot), 'ran');
    } finally {
      child.kill();
      fs.rmSync(slot, { force: true });
    }
  });
  await check('a lock held by a live render is respected', async () => {
    await c.withRenderSlot(
      () => assert.rejects(c.withRenderSlot(async () => 'ran', undefined, slot), /busy/i),
      undefined,
      slot,
    );
    assert(!fs.existsSync(slot));
  });
  await check('only one waiting process takes over a crashed render', async () => {
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => dead.on('exit', r));
    const rounds = Array.from({ length: 8 }, (_, i) => Date.now() + 5000 + i * 1500);
    const children: ChildProcess[] = Array.from({ length: 5 }, () =>
      spawn(process.execPath, [...process.execArgv, process.argv[1]], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: { ...process.env, MONTAGE_TEST_SLOT: slot, MONTAGE_TEST_ROUNDS: JSON.stringify(rounds) },
      }),
    );
    const exits = children.map((p) => new Promise<number | null>((r) => p.on('exit', r)));
    for (const at of rounds) {
      await sleep(Math.max(0, at - 200 - Date.now()));
      fs.writeFileSync(slot, String(dead.pid));
    }
    assert.deepEqual(await Promise.all(exits), [0, 0, 0, 0, 0]);
    const runs = fs
      .readFileSync(slot + '.log', 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x) as number[])
      .sort((a, b) => a[1] - b[1]);
    assert.equal(runs.length, 40);
    const overlaps = runs.filter((r, i) => i && r[1] < runs[i - 1][2]);
    assert.equal(overlaps.length, 0, overlaps.length + ' renders overlapped');
  });
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
if (failures.length) {
  console.error(failures.length + ' failed');
  process.exitCode = 1;
}
