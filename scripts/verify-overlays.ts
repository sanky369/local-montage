/** Cold-cache overlay concurrency and decoded equality check. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { REPO_ROOT } from '@local-montage/shared';
import { runCut, runFfmpeg } from '@local-montage/compositor';

const root = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'overlays-'));
const gsap = path.join(REPO_ROOT, 'node_modules/hyperframes/dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js');
const project = { slug: 'overlay_test', title: 'Test', width: 640, height: 360, fps: 24 };
const overlays = ['one', 'two'].map((id, i) => {
  const folder = path.join(root, id);
  fs.mkdirSync(folder);
  fs.copyFileSync(gsap, path.join(folder, 'gsap.min.js'));
  fs.writeFileSync(
    path.join(folder, 'index.html'),
    `<!doctype html><html><head><script src="./gsap.min.js"></script>
<style>*{margin:0} body{background:transparent} #main{width:640px;height:360px} #circle{position:absolute;left:${100 + i * 180}px;top:120px;width:100px;height:100px;border-radius:50%;background:${i ? 'orange' : 'teal'}}</style></head>
<body><div id="main" data-composition-id="main" data-width="640" data-height="360" data-start="0" data-duration="1"><div id="circle"></div></div>
<script>const tl=gsap.timeline({paused:true});tl.to('#circle',{x:100,duration:1});window.__timelines={main:tl};</script></body></html>`,
  );
  return { id, type: 'hyperframes', sourcePath: id, startSec: 0, durationSec: 1 };
});
fs.writeFileSync(path.join(root, 'project.json'), JSON.stringify(project));
fs.writeFileSync(
  path.join(root, 'timeline.json'),
  JSON.stringify({
    project,
    tracks: { video: [{ type: 'image', id: 'base', sourcePath: 'base.png', durationSec: 1 }], overlays },
  }),
);
await runFfmpeg(['-f', 'lavfi', '-i', 'color=navy:s=640x360', '-frames:v', '1', path.join(root, 'base.png')]);
const outputs = [];
for (const count of ['1', '2']) {
  process.env.MONTAGE_OVERLAY_WORKERS = count;
  const initial = os.freemem();
  let minimum = initial;
  const sample = setInterval(() => {
    minimum = Math.min(minimum, os.freemem());
  }, 200);
  const start = Date.now();
  try {
    const result = await runCut({ projectDir: root, commit: false, cacheDirRoot: path.join(root, count) });
    console.log({
      count,
      ms: Date.now() - start,
      systemFreeDropMiB: Math.round((initial - minimum) / 1048576),
      out: result.mp4Path,
    });
    const { stdout } = await runFfmpeg(['-i', result.mp4Path, '-an', '-f', 'framemd5', '-']);
    const frames = stdout
      .split('\n')
      .filter((x) => /^\d/.test(x))
      .map((x) => x.split(',').at(-1));
    assert.equal(frames.length, 24);
    assert(new Set(frames).size > 10);
    outputs.push(frames);
  } finally {
    clearInterval(sample);
  }
}
assert.deepEqual(outputs[0], outputs[1]);
console.log('PASS identical cold-cache overlay frames');
