/** Durable, single GPU queue. Run with npm run jobs -- <action> <slug> [id]. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { REPO_ROOT, getProjectDir, resolveBlenderBin, resolveFfmpegBin } from '@local-montage/shared';
import {
  readEdit,
  approveDraft,
  requireApproval,
  computeTimelineLayout,
  deliverCut,
  findLatestCut,
  freezeCut,
  runCut,
  sharedBlenderClient,
} from '@local-montage/compositor';

const [action, slug, arg, resolution, profile = 'web'] = process.argv.slice(2);
if (!/^[\w-]+$/.test(slug || '') || !slug) throw Error('Expected project slug');
const project = getProjectDir(slug);
const jobs = path.join(project, '.montage/tmp/jobs');
const read = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const write = (p: string, v: unknown) => {
  const tmp = p + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, p);
};
fs.mkdirSync(jobs, { recursive: true });
const env = () => {
  const identity = (file: string | null) =>
    file ? [file, fs.statSync(file).size, fs.statSync(file).mtimeMs] : null;
  const hash = createHash('sha256');
  const root = path.join(REPO_ROOT, 'packages/blender-worker');
  for (const f of fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    if (f.endsWith('.py')) hash.update(f).update(fs.readFileSync(path.join(root, f)));
  }
  return {
    node: process.version,
    platform: process.platform,
    blender: identity(resolveBlenderBin()),
    ffmpeg: identity(resolveFfmpegBin()),
    worker: hash.digest('hex'),
  };
};
const alive = (pid: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code !== 'ESRCH';
  }
};

const submitting = action === 'submit' || action === 'deliver';
const id = submitting ? process.env.MONTAGE_REQUEST_ID || randomUUID() : arg;
const log = (x: unknown) => console.log(JSON.stringify(x));
async function main() {
  if (action === 'list')
    return fs
      .readdirSync(jobs)
      .filter((f) => f.endsWith('.json'))
      .map((f) => read(path.join(jobs, f)));
  if (action === 'estimate') {
    const { timeline } = readEdit(project);
    const prior = findLatestCut(project, ['draft']);
    const seconds = computeTimelineLayout(timeline).totalDurationSec;
    const estimate = prior ? (seconds * prior.stageTimingsMs.total_ms) / (1000 * prior.durationSec) : null;
    return {
      seconds,
      frames: Math.round(seconds * timeline.project.fps),
      prior: prior?.hash,
      estimatedSeconds: estimate,
      energyKwh: estimate == null || !arg ? null : (estimate * Number(arg)) / 3600000,
      energyCost:
        estimate == null || !arg || !resolution ? null : (estimate * Number(arg) * Number(resolution)) / 3600000,
    };
  }
  if (action === 'approve') return approveDraft(project, arg, resolution, profile);
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw Error('Expected job UUID');
  const file = path.join(jobs, id + '.json');
  const control = file + '.control';
  if (submitting) {
    const signature = JSON.stringify([action, slug, arg, resolution, profile]);
    if (fs.existsSync(file)) {
      const prior = read(file);
      if (prior.signature !== signature) throw Error('Request ID reused with different arguments');
      return { id, hash: prior.hash, pid: prior.pid, state: prior.state, reused: true };
    }
    const lock = file + '.submit';
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    try {
      if (fs.existsSync(file)) throw Error('Request already submitted. Read job status.');
      let hash: string;
      if (action === 'deliver') {
        hash = requireApproval(project, arg, resolution, profile);
      } else {
        const { timeline } = readEdit(project);
        for (const item of [
          ...timeline.tracks.video,
          ...timeline.tracks.overlays,
          ...timeline.tracks.audio,
          ...timeline.cues,
          ...timeline.textures,
        ]) {
          for (const p of [
            'sourcePath' in item ? item.sourcePath : item.filePath,
            'outputPath' in item ? item.outputPath : null,
          ]) {
            if (p && (path.isAbsolute(p) || path.relative(project, path.resolve(project, p)).startsWith('..')))
              throw Error('Import external file before queuing: ' + p);
          }
        }
        hash = freezeCut(project, 'Snapshot for draft ' + id);
      }
      write(file, {
        id,
        slug,
        hash,
        signature,
        delivery: action === 'deliver',
        resolution,
        profile,
        environment: env(),
        state: 'queued',
        created: Date.now(),
      });
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }
  const job = read(file);
  const save = (state: string, data: object = {}) =>
    write(file, Object.assign(job, data, { state, updated: Date.now() }));
  if (action === 'status') {
    const active = alive(job.pid);
    const remaining =
      job.state === 'running' && job.step > 0 && job.started
        ? Math.max(0, (((Date.now() - job.started) / 1000) * (job.total - job.step)) / job.step)
        : null;
    const interrupted = !active && ['waiting', 'running'].includes(job.state);
    return {
      ...job,
      alive: active,
      estimatedRemainingSec: remaining === null ? null : [Math.round(remaining * 0.5), Math.ceil(remaining * 2)],
      recovery:
        job.state === 'paused'
          ? 'resume'
          : interrupted
            ? 'retry'
            : job.state === 'failed'
              ? /environment changed/i.test(job.error)
                ? 'Submit a new snapshot with current tools'
                : 'Check logs and dependencies before retry'
              : null,
    };
  }
  if (action === 'logs') return fs.readFileSync(file + '.log', 'utf8').slice(-8000);
  if (action === 'pause' || action === 'cancel') {
    if (['done', 'cancelled'].includes(job.state)) throw Error('Job already finished');
    write(control, action);
    if (!alive(job.pid)) save(action === 'pause' ? 'paused' : 'cancelled');
    return { id, requested: action };
  }
  if (!['run', 'submit', 'resume', 'retry', 'deliver'].includes(action)) throw Error('Unknown action');
  if (job.state === 'done' || job.state === 'cancelled' || (alive(job.pid) && job.pid !== process.pid))
    throw Error('Job already active or complete');
  if (action !== 'run') {
    fs.rmSync(control, { force: true });
    const fd = fs.openSync(file + '.log', 'a');
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], 'run', slug, id], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      cwd: REPO_ROOT,
    });
    fs.closeSync(fd);
    child.unref();
    return { id, hash: job.hash, pid: child.pid };
  }
  const check = () => {
    if (fs.existsSync(control)) throw Error(read(control));
  };
  try {
    save('waiting', { pid: process.pid, error: null, started: null, step: 0 });
    const checkEnvironment = () => {
      if (JSON.stringify(job.environment) !== JSON.stringify(env()))
        throw Error('Environment changed since submit');
    };
    checkEnvironment();
    const onProgress = (step: number, total: number, message: string) => {
      log(message);
      save('running', { step, total, message, started: job.started ?? Date.now() });
      check();
    };
    if (job.delivery) {
      const result = await deliverCut({
        projectDir: project,
        cutHash: job.hash,
        resolution: job.resolution,
        profile: job.profile,
        waitForSlot: check,
        // Tools can change while the job waits, so look again once it is its turn.
        onStart: checkEnvironment,
        onProgress,
      });
      save('done', { outPath: result.outPath, probe: result.probe });
    } else {
      const result = await runCut({
        projectDir: project,
        frozenDraft: job.hash,
        mode: 'draft',
        message: 'Queued draft',
        waitForSlot: check,
        onStart: checkEnvironment,
        onProgress,
      });
      save('done', {
        outPath: result.mp4Path,
        review: result.review,
        stageTimingsMs: result.manifest?.stageTimingsMs,
      });
    }
  } catch (e) {
    const state = fs.existsSync(control) ? (read(control) === 'pause' ? 'paused' : 'cancelled') : 'failed';
    save(state, { error: String(e) });
    if (state === 'failed') throw e;
  } finally {
    await sharedBlenderClient.shutdown();
  }
  return job;
}
main()
  .then(log)
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
