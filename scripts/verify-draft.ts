import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { computeShotCacheKey, draftSize, runCut, runFfmpeg, probeMedia } from '../packages/compositor/src/index.js';

assert.deepEqual(draftSize(1080, 1920), { width: 360, height: 640 });
assert.deepEqual(draftSize(3840, 1608), { width: 640, height: 268 });
assert.deepEqual(draftSize(320, 320), { width: 320, height: 320 });
fs.mkdirSync(path.join(REPO_ROOT, '.tools'), { recursive: true });
const projectDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'draft-test-'));
const write = (tracks: object) => fs.writeFileSync(path.join(projectDir, 'timeline.json'), JSON.stringify({
  project: { slug: 'draft-test', title: 'Draft QA', fps: 24 }, tracks,
}));
const cut = () => runCut({ projectDir, mode: 'draft', commit: false });
try {
  const key = async (textureDeps: string[]) => (await computeShotCacheKey({
    projectDir, shotId: 'hero', sourcePath: 'scene.txt', mode: 'draft', width: 640, height: 360,
    fps: 24, durationSec: 1, textures: [{ id: 'dial', outputPath: 'dial.png' }], textureDeps,
  })).hash;
  fs.writeFileSync(path.join(projectDir, 'scene.txt'), 'scene');
  fs.writeFileSync(path.join(projectDir, 'dial.png'), 'before');
  const before = await key(['dial']);
  const unrelated = await key([]);
  assert.equal(before, await key(['dial.png']));
  fs.writeFileSync(path.join(projectDir, 'dial.png'), 'after');
  assert.notEqual(before, await key(['dial']));
  assert.equal(unrelated, await key([]));
  const src = path.join(projectDir, 'flash.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=red:s=320x180:r=24:d=1', '-vf',
    "drawbox=color=black:t=fill:enable='eq(n,10)'", src]);
  const video = [{ id: 'flash', type: 'footage', sourcePath: 'flash.mp4', durationSec: 1 }];
  write({ video, audio: [{ id: 'bad', type: 'voice', filePath: 'flash.mp4', startSec: 0 },
    { id: 'missing', type: 'music', filePath: 'missing.wav', startSec: 0 }] });
  await assert.rejects(cut(), /Preflight failed:[\s\S]*no audio stream[\s\S]*missing.wav/);
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=blue:s=320x180', '-frames:v', '1', path.join(projectDir, 'blue.png')]);
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=green:s=300x150', '-frames:v', '1', path.join(projectDir, 'logo.png')]);
  write({ video: [...video, ...Array.from({ length: 5 }, (_, i) => ({
    id: 'blue'+i, type: 'image', sourcePath: 'blue.png', durationSec: 1,
  }))], overlays: [{ id: 'logo', type: 'image', sourcePath: 'logo.png', fit: 'native',
    x: 'W-w-60', y: 60, startSec: 1, durationSec: 5 }] });
  const result = await cut();
  const review = result.review;
  assert(review && 'reportPath' in review, JSON.stringify(review));
  assert.equal(review.sheets.length, 2);
  for (const file of review.sheets) assert((await probeMedia(file)).width > 0);
  const report = JSON.parse(fs.readFileSync(review.reportPath, 'utf8'));
  assert.equal(report.decodedFrames, 144);
  assert.deepEqual(report.shots[5].frames, [120, 132, 143]);
  assert.deepEqual(report.findings.map((f: any) => [f.kind, f.first]), [['near-black', 10], ['abrupt-change', 11]]);
  const rgb = path.join(projectDir, 'frame.rgb');
  await runFfmpeg(['-ss', '2', '-i', result.mp4Path, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', rgb]);
  const pixels = fs.readFileSync(rgb);
  for (const [x, y, green] of [[510,40,0], [530,40,1], [610,40,1], [630,40,0], [560,80,0]]) {
    assert.equal(Number(pixels[(640*y+x)*3+1] > 80), green, 'overlay at '+x+','+y);
  }
  console.log('Draft checks passed', result.encoder, report.findings);
} finally {
  fs.rmSync(projectDir, { recursive: true, force: true });
}
