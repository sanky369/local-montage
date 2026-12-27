import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from '@local-montage/shared';
import { readEdit, fileDigest, runFfmpeg } from '@local-montage/compositor';
const root = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'variant-'));
const dir = path.join(root, 'original');
const dest = path.join(root, 'spanish');
const write = (name: string, data: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
const run = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/' + script + '.ts', ...args], {
    env: { ...process.env, PROJECTS_ROOT: root },
    windowsHide: true,
  });
try {
  fs.mkdirSync(path.join(dir, 'shots/card'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'));
  const project = { slug: 'original', title: 'Sample', width: 1920, height: 1080, aspect: '16:9', fps: 24 };
  write('project.json', project);
  const page =
    '<main data-montage-responsive data-width="1920" data-height="1080" style="display:flex;flex-wrap:wrap;width:100%;overflow-wrap:anywhere">{{label:formula}}</main>';
  fs.writeFileSync(path.join(dir, 'shots/card/index.html'), page);
  write('timeline.json', {
    project,
    tracks: { video: [{ type: 'hyperframes', id: 'card', sourcePath: 'shots/card', durationSec: 1 }] },
  });
  const wav = path.join(dir, 'assets/marker.wav');
  await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=400:duration=2.5', wav]);
  const text = 'La suma de uno y dos es tres.';
  const words = text.split(' ').map((word, i) => ({ id: 'w' + i, word, start: i * 0.3, end: i * 0.3 + 0.25 }));
  write('recipe.json', {
    slug: 'spanish',
    title: 'Suma',
    promise: 'Sumar',
    opening: '¿Cuánto?',
    payoff: 'Tres',
    aspect: '9:16',
    responsive: ['video_card'],
    labels: { formula: text },
    script: {
      locale: 'es',
      lines: [
        {
          id: 'voice',
          shot: 'card',
          durationSec: 2.5,
          text,
          words,
          filePath: 'assets/marker.wav',
          sha256: fileDigest(wav),
        },
      ],
      bindings: [{ id: 'answer', track: 'event', anchor: { kind: 'word', line: 'voice', word: 'w7' } }],
    },
  });
  run('variant', 'original', path.join(dir, 'recipe.json'));
  const edit = readEdit(dest);
  assert.equal(edit.totalDurationSec, 2.5);
  assert.equal(edit.events.card[0].frame, 50);
  const html = fs.readFileSync(path.join(dest, 'shots/card/index.html'), 'utf8');
  assert(html.includes(text) && html.includes('data-width="1080"'));
  assert.equal(fs.readFileSync(path.join(dir, 'shots/card/index.html'), 'utf8'), page);
  fs.writeFileSync(
    path.join(dest, 'poses.json'),
    JSON.stringify({
      mouthCues: [
        { start: 0, end: 0.25, value: 'A' },
        { start: 0.25, end: 0.4, value: 'X' },
      ],
    }),
  );
  run('dialogue', 'spanish', 'voice', 'poses.json');
  assert.equal(fs.readdirSync(path.join(dest, 'assets/dialogue')).length, 1);
  console.log('PASS Spanish responsive variant, +36 frames, word reveal and editable dialogue poses');
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
