/** Render checks for overlay events, trimmed shots, unreachable assets, generated textures and approvals. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { REPO_ROOT } from '@local-montage/shared';
import {
  approveDraft,
  changedPathsSinceCut,
  hfCheck,
  hfRender,
  requireApproval,
  runCut,
  runFfmpeg,
  withComposition,
} from '@local-montage/compositor';

const dir = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'composite-'));
const file = (name: string) => path.join(dir, name);
const failures: string[] = [];
async function check(name: string, test: () => unknown) {
  try {
    await test();
    console.log('PASS', name);
  } catch (e: any) {
    failures.push(name);
    console.log('FAIL', name + ':', String(e.message).split('\n').slice(0, 6).join('\n  '));
  }
}
const project = { slug: 'composite', title: 'Composite', width: 640, height: 360, fps: 24 };
const gsap = path.join(REPO_ROOT, 'node_modules/hyperframes/dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js');
/** Left half: green when `event` arrives at `sec`, else red. Right half: a green image. */
function card(name: string, event: string, sec: number, duration: number) {
  const out = file('shots/' + name);
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(gsap, path.join(out, 'gsap.min.js'));
  fs.copyFileSync(file('assets/shared.png'), path.join(out, 'shared.png'));
  fs.writeFileSync(
    path.join(out, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><script src="./gsap.min.js"></script>
<style>*{margin:0}#root{width:640px;height:360px;position:relative;overflow:hidden}#left,img{position:absolute;top:0;width:320px;height:360px}#left{left:0;background:#f00}img{left:320px}</style></head>
<body><div id="root" data-composition-id="main" data-width="640" data-height="360" data-start="0" data-duration="${duration}">
<div id="left"></div><img src="shared.png"></div>
<script>const e=window.MONTAGE?.events?.find(e=>e.id==='${event}');
if(e&&Math.abs(e.sec-${sec})<.001)document.getElementById('left').style.background='#0f0';
const tl=gsap.timeline({paused:true});tl.set({}, {}, ${duration});window.__timelines={main:tl};</script></body></html>`,
  );
}
async function pixel(mp4: string, sec: number, x: number) {
  const raw = dir + '-pixel.rgb';
  await runFfmpeg([
    '-y',
    '-v',
    'error',
    '-ss',
    String(sec),
    '-i',
    mp4,
    '-frames:v',
    '1',
    '-vf',
    `crop=16:16:${x}:172,scale=1:1:flags=area,format=rgb24`,
    '-f',
    'rawvideo',
    raw,
  ]);
  const [r, g, b] = fs.readFileSync(raw);
  return r > 150 && g < 90 ? 'red' : g > 150 && r < 90 ? 'green' : b > 150 ? 'blue' : [r, g, b].join();
}
const image = (name: string, color: string) =>
  runFfmpeg([
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=' + color + ':s=640x360',
    '-frames:v',
    '1',
    file(name),
  ]);

try {
  fs.mkdirSync(file('assets'));
  await image('assets/shared.png', 'lime');
  await image('assets/source.png', 'blue');
  card('trimmed', 'pop', 1.5, 2);
  card('label', 'hit', 0.25, 0.4);
  fs.writeFileSync(file('project.json'), JSON.stringify(project));
  fs.writeFileSync(
    file('timeline.json'),
    JSON.stringify({
      project,
      textures: [
        {
          id: 'board',
          type: 'image',
          sourcePath: 'assets/source.png',
          outputPath: 'assets/textures/board.png',
        },
      ],
      tracks: {
        video: [
          { id: 'a', type: 'hyperframes', sourcePath: 'shots/trimmed', inSec: 1, durationSec: 1 },
          { id: 'b', type: 'image', sourcePath: 'assets/textures/board.png', durationSec: 1 },
        ],
        overlays: [
          { id: 'label', type: 'hyperframes', sourcePath: 'shots/label', startSec: 1, durationSec: 0.4 },
        ],
      },
      script: {
        lines: [],
        bindings: [
          { track: 'event', id: 'pop', anchor: { kind: 'shot', shot: 'a' }, offsetFrames: 12 },
          { track: 'event', id: 'hit', anchor: { kind: 'shot', shot: 'b' }, offsetFrames: 12 },
          {
            track: 'overlay',
            id: 'label',
            anchor: { kind: 'shot', shot: 'b' },
            offsetFrames: 6,
            until: { kind: 'shot', shot: 'b' },
          },
        ],
      },
    }),
  );
  // Before the cut: the HyperFrames browser keeps the folder open for a while.
  await check('a file outside the composition folder is an error, with or without events', async () => {
    card('../other/outside', 'none', 0, 0.2);
    const html = file('other/outside/index.html');
    const page = fs.readFileSync(html, 'utf8');
    const size = { fps: 24, width: 640, height: 360 };
    const render = (events: unknown[]) =>
      withComposition(dir, file('other/outside'), { ...size, events }, (composition) =>
        hfRender(composition, { outPath: file('outside.mp4'), fps: 24 }),
      );
    const message = /index\.html.*\.\.\/\.\.\/assets\/shared\.png.*outside/s;
    fs.writeFileSync(html, page.replace('src="shared.png"', 'src="../../assets/shared.png"'));
    await assert.rejects(render([]), message);
    await assert.rejects(render([{ id: 'x', frame: 0, sec: 0 }]), message);
    await assert.rejects(hfCheck(file('other/outside')), message);
    fs.writeFileSync(html, page.replace('*{margin:0}', '*{margin:0}body{background:url(../x.png)}'));
    await assert.rejects(render([]), /\.\.\/x\.png/);
    // From a subfolder, ../ can stay inside the composition.
    fs.mkdirSync(file('other/outside/css'));
    fs.writeFileSync(file('other/outside/css/style.css'), '#left{background:url("../shared.png")}');
    fs.writeFileSync(html, page.replace('<style>', '<link rel="stylesheet" href="css/style.css"><style>'));
    await render([]);
  });
  const cut = await runCut({ projectDir: dir });
  await check('a trimmed shot receives its events in scene time', async () =>
    assert.equal(await pixel(cut.mp4Path, 0.5, 160), 'green'),
  );
  await check('a shot with events loads its own assets', async () =>
    assert.equal(await pixel(cut.mp4Path, 0.5, 480), 'green'),
  );
  await check('an overlay receives events in its own time', async () =>
    assert.equal(await pixel(cut.mp4Path, 1.45, 160), 'green'),
  );
  await check('an overlay bound to a shot’s end holds its last frame', async () =>
    assert.equal(await pixel(cut.mp4Path, 1.9, 480), 'green'),
  );
  await check('no staged composition is left behind', () =>
    assert.deepEqual(fs.readdirSync(file('shots')).sort(), ['label', 'trimmed']),
  );
  await check('a texture made by a cut is available to stills', () =>
    assert(fs.existsSync(file('assets/textures/board.png'))),
  );
  await check('a generated texture does not count as a change to the reviewed film', () => {
    assert.deepEqual(changedPathsSinceCut(dir, cut.manifest!.hash), []);
    fs.writeFileSync(file('note.txt'), 'x');
    assert.deepEqual(changedPathsSinceCut(dir, cut.manifest!.hash), ['note.txt']);
    fs.rmSync(file('note.txt'));
  });
  await check('approving 4K keeps the 1080p approval', () => {
    const hash = cut.manifest!.hash;
    approveDraft(dir, hash, '1080p');
    approveDraft(dir, hash, '4k');
    approveDraft(dir, hash, '1080p', 'prores');
    for (const [resolution, profile] of [['1080p'], ['4k'], ['1080p', 'prores']])
      assert.equal(requireApproval(dir, hash, resolution, profile), hash);
    assert.throws(() => requireApproval(dir, hash, '4k', 'dnxhr'), /mismatch/i);
  });
  await check('an approval recorded by the previous version still counts', () => {
    const { hash, mp4Path } = cut.manifest!;
    const folder = path.dirname(mp4Path);
    const record = approveDraft(dir, hash, '4k');
    for (const f of fs.readdirSync(folder)) if (f.startsWith('approval')) fs.rmSync(path.join(folder, f));
    fs.writeFileSync(path.join(folder, 'approval.json'), JSON.stringify(record));
    assert.equal(requireApproval(dir, hash, '4k'), hash);
    assert.throws(() => requireApproval(dir, hash, '1080p'), /mismatch/i);
  });
} finally {
  fs.rmSync(dir + '-pixel.rgb', { force: true });
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
if (failures.length) {
  console.error(failures.length + ' failed');
  process.exitCode = 1;
}
