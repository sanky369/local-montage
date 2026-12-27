import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '@local-montage/shared';
import { runFfmpeg, probeMedia, withRenderSlot } from '@local-montage/compositor';

const root = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'agent-'));
const slug = 'test';
const dir = path.join(root, slug);
fs.mkdirSync(dir);
const client = new Client({ name: 'agent-tests', version: '1' });
async function call(name: string, params: object = {}, fail = false) {
  const r: any = await client.callTool({ name, arguments: { slug, ...params } }, { timeout: 240000 });
  const value = JSON.parse(r.content[0].text);
  assert.equal(!!r.isError, fail, JSON.stringify(value).slice(0, 1500));
  return value;
}
async function wait(id: string) {
  for (let i = 0; i < 220; i++) {
    const { job } = await call('job_status', { action: 'status', id });
    if (job.state === 'done') return job;
    if (job.state === 'failed') throw Error(job.error);
    await sleep(400);
  }
  throw Error('Job did not finish');
}
try {
  const env = { ...process.env, PROJECTS_ROOT: root } as Record<string, string>;
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['packages/mcp-server/dist/index.js', '--stdio'],
      cwd: REPO_ROOT,
      env,
    }),
  );
  const project = { slug, title: 'Review', fps: 24, width: 640, height: 360 };
  const tracks = {
    video: ['a', 'b'].map((id) => ({ id, type: 'image', sourcePath: 'card.png', durationSec: 1 })),
  };
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=green:s=640x360', '-frames:v', '1', path.join(dir, 'card.png')]);
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project));
  fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify({ project, tracks }));
  const { revision } = await call('project_status');
  await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=450:duration=0.75', path.join(dir, 'test.wav')]);
  const info = await call('recording_info', { filePath: 'test.wav' });
  const patch = {
    revision,
    change: {
      kind: 'script',
      script: {
        lines: [
          {
            id: 'line',
            shot: 'a',
            text: 'Test',
            filePath: 'test.wav',
            sha256: info.sha256,
            durationSec: info.durationSec,
            words: [{ id: 'w', word: 'Test', start: 0, end: 0.7 }],
          },
        ],
        bindings: [{ track: 'event', id: 'test', anchor: { kind: 'shot', shot: 'b' } }],
      },
    },
  };
  const plan = await call('plan_edit', patch);
  assert.equal(plan.revision, revision);
  const proposed = await call('preview_edit', patch);
  assert.equal((await call('project_status')).revision, revision);
  assert.equal((await probeMedia(proposed.out)).durationSec, 2);
  const editRequest = { ...patch, requestId: randomUUID() };
  const applied = await call('apply_edit', editRequest);
  assert.equal((await call('apply_edit', editRequest)).reused, true);
  await call('plan_edit', { revision: applied.revision, change: { kind: 'restore', backupRevision: revision } });
  assert.notEqual(applied.revision, revision);
  await call('apply_edit', patch, true);
  const requestId = randomUUID();
  const { job } = await call('job_submit', { requestId });
  const duplicate = await call('job_submit', { requestId });
  assert.equal(duplicate.job.id, job.id);
  assert.equal(duplicate.job.reused, true);
  const edit = { revision: applied.revision, change: { kind: 'duration', shot: 'a', frames: 36 } };
  await call('apply_edit', edit);
  const completed = await wait(job.id);
  assert.equal((await probeMedia(completed.outPath)).durationSec, 2);
  const review = await call('review_cut', { cutHash: job.hash });
  assert.equal(review.qa.decodedFrames, 48);
  const second = await call('cut', { mode: 'draft' });
  const proxy = await call('preview_range', {
    cutHash: second.cutHash,
    shot: 'b',
    durationSec: 0.5,
    phone: true,
    handlesSec: 0.25,
    monitor: 'speaker',
  });
  assert((await probeMedia(proxy.out)).hasAudio);
  assert.equal((await probeMedia(proxy.out)).width, 360);
  assert(fs.existsSync(proxy.still));
  const compared = await call('compare_cuts', { before: job.hash, after: second.cutHash, shot: 'b' });
  assert.equal(compared.durationDelta, 0.5);
  // Tools changed while a job waits for the renderer: it must not start with them.
  const probe = path.join(REPO_ROOT, 'packages/blender-worker', 'verify_' + randomUUID().slice(0, 8) + '.py');
  try {
    const queued = await withRenderSlot(async () => {
      const { job } = await call('job_submit');
      while ((await call('job_status', { action: 'status', id: job.id })).job.state !== 'waiting') await sleep(200);
      await sleep(1500);
      fs.writeFileSync(probe, '# Temporary file from verify-agent\n');
      return job;
    });
    await assert.rejects(wait(queued.id), /Environment changed/);
  } finally {
    fs.rmSync(probe, { force: true });
  }
  const delivery = { cutHash: second.cutHash, resolution: '1080p' };
  await call('job_submit', { delivery }, true);
  await call('draft_approve', { ...delivery, userConfirmed: true });
  const ready = await wait((await call('job_submit', { delivery })).job.id);
  const release = await call('package_release', {
    delivery: path.basename(ready.outPath),
    title: 'Test',
    captioned: true,
    pairs: [{ title: 'Test', cover: 0 }],
    hypothesis: 'Check second shot',
  });
  assert((await probeMedia(path.join(release.out, 'captioned.mp4'))).hasAudio);
  const result = await call('retention_import', {
    release: path.basename(release.out),
    durationSec: 2.5,
    buckets: [
      { from: 0, to: 0.4, ratio: 1 },
      { from: 0.4, to: 0.8, ratio: 0.75 },
    ],
  });
  assert.equal(result.mapped[1].ambiguous, true);
  assert.equal(result.mapped[1].events[0].id, 'test');
  console.log(
    'PASS MCP revision conflicts, frozen queue, preview, comparison, approval, release and retention overlap',
  );
} finally {
  await client.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
