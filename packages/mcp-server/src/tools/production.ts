import { audienceRetention, channelQuery } from './analytics.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  REPO_ROOT,
  ScriptSchema,
  LineSchema,
  TimelineSchema,
  StorySchema,
  resolveBlenderBin,
  resolveManimPython,
  resolveFfmpegBin,
} from '@local-montage/shared';
import {
  hfInspect,
  runCut,
  fileDigest,
  digest,
  resolveEdit,
  readEdit,
  checkRecording,
  probeMedia,
  mediaPath,
  findLatestCut,
  runFfmpeg,
  getCutManifestForRef,
  requireApproval,
  type Edit,
} from '@local-montage/compositor';
import { okResult, errResult, resolveExistingProjectDir, resolveContainedPath } from '../helpers.js';

const read = (name: string) => JSON.parse(fs.readFileSync(name, 'utf8'));
const slug = z.string().regex(/^[\w-]+$/);
const hash = z.string().min(1);
const revision = (dir: string) =>
  digest(
    JSON.stringify(
      ['timeline.json', 'story.json', 'project.json'].map((f) => {
        const p = path.join(dir, f);
        return fs.existsSync(p) ? digest(fs.readFileSync(p)) : null;
      }),
    ),
  );
function artifact(dir: string, ref: string) {
  const cut = getCutManifestForRef(dir, ref);
  if (!cut) throw Error('Unknown rendered cut ' + ref);
  const root = path.dirname(cut.mp4Path);
  const editFile = path.join(root, 'edit.json');
  return { cut, root, edit: fs.existsSync(editFile) ? (read(editFile) as Edit) : undefined };
}
function diff(a: Edit, b: Edit) {
  return {
    durationDelta: b.totalDurationSec - a.totalDurationSec,
    shots: b.shots.map((s, i) => {
      const prev = a.shots.find((v) => v.clipId === s.clipId);
      const old = a.timeline.tracks.video.find((v) => v.id === s.clipId);
      const changed =
        JSON.stringify([old, a.events[s.clipId]]) !==
        JSON.stringify([b.timeline.tracks.video[i], b.events[s.clipId]]);
      return {
        shot: s.clipId,
        shiftFrames: prev ? s.startFrame - prev.startFrame : null,
        voiceChanged:
          JSON.stringify(a.timeline.script?.lines.find((l) => l.shot === s.clipId)) !==
          JSON.stringify(b.timeline.script?.lines.find((l) => l.shot === s.clipId)),
        localInputsChanged: changed,
      };
    }),
    events: b.events,
    chapters: b.chapters,
    captions: b.captions,
    overlays: b.timeline.tracks.overlays.map(({ id, startSec }) => ({ id, startSec })),
    audio: [...b.timeline.tracks.audio, ...b.timeline.cues].map(({ id, startSec }) => ({ id, startSec })),
    warnings: b.warnings,
  };
}
const patch = z.object({
  slug,
  revision: hash,
  requestId: z.string().uuid().optional(),
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('restore'), backupRevision: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.object({ kind: z.literal('script'), script: ScriptSchema }),
    z.object({ kind: z.literal('line'), line: LineSchema }),
    z.object({
      kind: z.literal('offset'),
      track: z.enum(['event', 'cue', 'audio', 'chapter', 'overlay']),
      id: slug,
      frames: z.number().int(),
    }),
    z.object({ kind: z.literal('duration'), shot: slug, frames: z.number().int().positive() }),
  ]),
});
export async function editProject(
  dir: string,
  args: z.infer<typeof patch>,
  apply: boolean,
  onPlan?: (edit: Edit) => void,
) {
  const folder = path.join(dir, '.montage/tmp/edits');
  const receipt = apply && args.requestId ? path.join(folder, args.requestId + '.receipt.json') : undefined;
  const signature = digest(JSON.stringify(args));
  if (receipt && fs.existsSync(receipt)) {
    const saved = read(receipt);
    if (saved.signature !== signature) throw Error('Request ID already used for another edit');
    return { ...saved.result, reused: true };
  }
  const check = () => {
    if (revision(dir) !== args.revision) throw Error('Revision conflict. Run project_status and replan.');
  };
  check();
  const target = path.join(dir, 'timeline.json');
  let raw = read(target);
  const t = TimelineSchema.parse(raw);
  const storyFile = path.join(dir, 'story.json');
  const story = fs.existsSync(storyFile) ? StorySchema.parse(read(storyFile)) : undefined;
  const before = resolveEdit(t, story);
  const c = args.change;
  if (c.kind === 'restore') raw = read(path.join(dir, '.montage/tmp/edits', c.backupRevision + '.json'));
  else if (c.kind === 'script') raw.script = c.script;
  else if (c.kind === 'duration') {
    const i = t.tracks.video.findIndex((v) => v.id === c.shot);
    if (i < 0) throw Error('Unknown shot ' + c.shot);
    raw.tracks.video[i].durationSec = c.frames / t.project.fps;
  } else if (c.kind === 'line') {
    const i = t.script?.lines.findIndex((l) => l.id === c.line.id) ?? -1;
    if (i < 0) throw Error('Unknown line ' + c.line.id);
    raw.script.lines[i] = c.line;
  } else {
    const i = t.script?.bindings.findIndex((b) => b.id === c.id && b.track === c.track) ?? -1;
    if (i < 0) throw Error('Unknown binding ' + c.id);
    raw.script.bindings[i].offsetFrames = c.frames;
  }
  const after = resolveEdit(TimelineSchema.parse(raw), story);
  for (const line of after.timeline.script?.lines ?? []) await checkRecording(dir, line);
  check();
  onPlan?.(after);
  let backup: string | undefined;
  if (apply) {
    fs.mkdirSync(folder, { recursive: true });
    backup = path.join(folder, args.revision + '.json');
    const tmp = path.join(folder, randomUUID());
    fs.copyFileSync(target, backup);
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
    check();
    fs.renameSync(tmp, target);
  }
  const delta = diff(before, after);
  const result = {
    applied: apply,
    revision: revision(dir),
    backup,
    ...delta,
    draftReviewRequired: JSON.stringify(before) !== JSON.stringify(after),
    affected: delta.shots
      .filter((s) => s.shiftFrames || s.localInputsChanged || s.voiceChanged)
      .map((s) => ({
        ...s,
        reason: s.localInputsChanged
          ? 'Shot parameters or local event changed'
          : s.voiceChanged
            ? 'Voice or alignment changed'
            : 'Placement only',
        affectedFootageSec: s.localInputsChanged
          ? after.timeline.tracks.video.find((v) => v.id === s.shot)?.durationSec
          : 0,
      })),
  };
  if (receipt) fs.writeFileSync(receipt, JSON.stringify({ signature, result }), { flag: 'wx' });
  return result;
}

export function registerProductionTools(server: McpServer) {
  function tool<S extends z.ZodObject<any>>(
    name: string,
    description: string,
    inputSchema: S,
    fn: (dir: string, args: z.infer<S>) => Promise<object> | object,
  ) {
    const call = async (args: any) => {
      const start = Date.now();
      try {
        return okResult({ ok: true, ...(await fn(resolveExistingProjectDir(args.slug), args)) });
      } catch (e) {
        return errResult(name, e, start);
      }
    };
    const schema: z.ZodObject<any> = inputSchema;
    server.registerTool(name, { description, inputSchema: schema }, call);
  }
  tool(
    'project_status',
    'Inspect resolved timing, dependencies and next actions without executing shot code.',
    z.object({ slug }),
    async (dir) => {
      const edit = readEdit(dir);
      const t = edit.timeline;
      const notes = path.join(dir, '.montage/notes.json');
      const latest = findLatestCut(dir, ['draft']);
      const delivery = latest ? path.join(path.dirname(latest.mp4Path), 'approval.json') : null;
      const files = [...t.tracks.video, ...t.tracks.overlays]
        .flatMap((v) => [v.sourcePath, ...(v.deps ?? [])])
        .concat(t.tracks.audio.map((a) => a.filePath));
      const missing = files.filter(
        (p) => !fs.existsSync(path.resolve(dir, p)) && !t.textures.some((tex) => tex.outputPath === p),
      );
      const tracked = fs.existsSync(path.join(dir, '.git'))
        ? await promisify(execFile)('git', ['ls-files', '-z'], { cwd: dir, windowsHide: true, maxBuffer: 16e6 })
        : null;
      const paths = tracked?.stdout.split('\0') ?? [];
      const locale = t.script?.locale ?? 'en';
      return {
        untrackedInputs: files.filter((f) => !paths.some((p) => p === f || p.startsWith(f + '/'))),
        locale,
        localeSupported: (() => {
          try {
            return Intl.NumberFormat.supportedLocalesOf(locale.replaceAll('_', '-')).length > 0;
          } catch {
            return false;
          }
        })(),
        plannedBlenderFrames: edit.shots.reduce(
          (n, s, i) => n + (t.tracks.video[i].type === 'blender' ? s.endFrame - s.startFrame : 0),
          0,
        ),
        revision: revision(dir),
        latestDraft: latest?.hash,
        missing,
        shots: edit.shots,
        events: edit.events,
        warnings: edit.warnings,
        script: t.script,
        openNotes: fs.existsSync(notes) ? read(notes).filter((n: any) => n.status === 'open') : [],
        tools: {
          blender: !!resolveBlenderBin(),
          ffmpeg: !!resolveFfmpegBin(),
          manim: !!resolveManimPython(),
          hyperframes: read(path.join(REPO_ROOT, 'node_modules/hyperframes/package.json')).version,
        },
        diskFreeBytes: (() => {
          const st = fs.statfsSync(dir);
          return st.bavail * st.bsize;
        })(),
        pendingReview: latest
          ? { hash: latest.hash, approval: delivery && fs.existsSync(delivery) ? read(delivery) : null }
          : undefined,
        next: missing.length
          ? 'Supply missing dependencies'
          : latest
            ? 'Check draft revision and review notes'
            : 'Submit a draft after sample approval',
      };
    },
  );
  tool(
    'hyperframes_inspect',
    'Validate a composition or measure local audio, video properties or cuts.',
    z.object({
      slug,
      target: hash,
      kind: z.enum(['validate', 'audio', 'probe', 'cuts']),
    }),
    (dir, a) => hfInspect(resolveContainedPath(dir, a.target), a.kind),
  );
  tool(
    'recording_info',
    'Measure a project recording and obtain its content digest for a linked line.',
    z.object({ slug, filePath: hash }),
    async (dir, a) => {
      const p = mediaPath(dir, a.filePath);
      const info = await probeMedia(p);
      if (!info.hasAudio) throw Error('No audio');
      return { filePath: a.filePath, durationSec: info.durationSec, sha256: fileDigest(p) };
    },
  );
  tool(
    'plan_edit',
    'Dry-run a script, line, duration or binding change. Offsets are absolute relative to their anchor.',
    patch,
    (d, a) => editProject(d, a, false),
  );
  tool('apply_edit', 'Apply a planned edit with revision check and recoverable timeline backup.', patch, (d, a) =>
    editProject(d, a, true),
  );
  const job = async (args: string[], requestId?: string) => {
    const env = { ...process.env, MONTAGE_REQUEST_ID: requestId ?? '' };
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'scripts/jobs.ts', ...args],
      { cwd: REPO_ROOT, windowsHide: true, maxBuffer: 8e6, env },
    );
    return { job: JSON.parse(stdout.trim().split('\n').at(-1)!) };
  };
  tool(
    'job_submit',
    'Queue a draft, or a delivery of a confirmed draft.',
    z.object({
      slug,
      requestId: z.string().uuid().optional(),
      delivery: z
        .object({
          cutHash: hash,
          resolution: z.enum(['1080p', '4k']),
          profile: z.enum(['web', 'prores', 'dnxhr']).default('web'),
        })
        .optional(),
    }),
    (_, a) =>
      job(
        a.delivery
          ? ['deliver', a.slug, a.delivery.cutHash, a.delivery.resolution, a.delivery.profile]
          : ['submit', a.slug],
        a.requestId,
      ),
  );
  tool(
    'job_status',
    'List jobs, estimate cost, inspect status or read logs.',
    z.object({ slug, action: z.enum(['list', 'estimate', 'status', 'logs']), id: z.string().uuid().optional() }),
    (_, a) => job([a.action, a.slug, a.id ?? '']),
  );
  tool(
    'job_control',
    'Pause, resume, cancel or retry a queued job.',
    z.object({ slug, action: z.enum(['pause', 'resume', 'cancel', 'retry']), id: z.string().uuid() }),
    (_, a) => job([a.action, a.slug, a.id]),
  );
  tool(
    'review_cut',
    'Read QA findings, timing and filmstrip for one rendered cut.',
    z.object({ slug, cutHash: hash }),
    (dir, a) => {
      const { root, edit, cut } = artifact(dir, a.cutHash);
      const report = path.join(root, 'review/review.json');
      const mixFile = path.join(root, 'mix.json');
      const qa = fs.existsSync(report) ? read(report) : null;
      const evidence = [...(qa?.findings ?? []), ...(qa?.advisories ?? [])].map((f) => {
        const shot = edit?.timeline.tracks.video.find((v) => v.id === f.clipId);
        const sec = f.first / (edit?.timeline.project.fps ?? qa.fps);
        return {
          kind: f.kind,
          source: shot?.sourcePath,
          frame: f.first,
          clipId: f.clipId,
          preview: { slug: a.slug, cutHash: a.cutHash, startSec: sec, durationSec: 1, handlesSec: 1 },
          words: edit?.words.filter((w) => w.start <= sec + 1 && w.end >= sec - 1),
        };
      });
      return {
        cut,
        report,
        mix: fs.existsSync(mixFile) ? read(mixFile) : null,
        qa,
        evidence,
        warnings: edit?.warnings,
        events: edit?.events,
      };
    },
  );
  tool(
    'preview_edit',
    'Render a proposed edit as an uncommitted draft using the shot cache. Executes trusted project code.',
    patch,
    async (dir, a) => {
      let previewEdit: Edit | undefined;
      const plan = await editProject(dir, a, false, (edit) => {
        previewEdit = edit;
      });
      if (!previewEdit) throw Error('Missing proposed edit');
      const draft = await runCut({ projectDir: dir, commit: false, mode: 'draft', previewEdit });
      return { plan, out: draft.mp4Path, review: draft.review, stale: revision(dir) !== a.revision };
    },
  );
  tool(
    'preview_range',
    'Extract a synchronized proxy from a rendered cut, optionally relative to a shot.',
    z.object({
      slug,
      cutHash: hash,
      shot: slug.optional(),
      handlesSec: z.number().min(0).max(10).default(0),
      phone: z.boolean().default(false),
      monitor: z.enum(['stereo', 'mono', 'speaker']).default('stereo'),
      startSec: z.number().default(0),
      durationSec: z.number().positive().max(60),
    }),
    async (dir, a) => {
      const { cut, edit } = artifact(dir, a.cutHash);
      const shot = edit?.shots.find((s) => s.clipId === a.shot);
      if (a.shot && !shot) throw Error('Unknown shot or legacy cut without edit.json');
      const requested = (shot?.startSec ?? 0) + a.startSec;
      const start = Math.max(0, requested - a.handlesSec);
      const duration = Math.min(cut.durationSec, requested + a.durationSec + a.handlesSec) - start;
      if (duration <= 0) throw Error('Empty preview range');
      if (start >= cut.durationSec) throw Error('Range starts outside cut');
      const out = path.join(dir, '.montage/tmp', randomUUID() + '.mp4');
      fs.mkdirSync(path.dirname(out), { recursive: true });
      await runFfmpeg([
        '-ss',
        String(start),
        '-i',
        cut.mp4Path,
        '-t',
        String(duration),
        ...(a.monitor === 'stereo'
          ? []
          : ['-ac', '1', ...(a.monitor === 'speaker' ? ['-af', 'highpass=f=300,lowpass=f=3800'] : [])]),
        '-vf',
        a.phone
          ? 'scale=360:640:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=360:640:(ow-iw)/2:(oh-ih)/2'
          : 'scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        out,
      ]);
      const still = out + '.png';
      await runFfmpeg(['-i', out, '-frames:v', '1', still]);
      return {
        start,
        duration,
        out,
        still,
        firstFrame: edit ? Math.round(start * edit.timeline.project.fps) : undefined,
        words: edit?.words.filter((w) => w.end > start && w.start < start + duration),
      };
    },
  );
  tool(
    'compare_cuts',
    'Compare resolved timings and synchronized shot frames with stereo A/B audio.',
    z.object({ slug, before: hash, after: hash, shot: slug }),
    async (dir, a) => {
      const left = artifact(dir, a.before),
        right = artifact(dir, a.after);
      if (!left.edit || !right.edit) throw Error('Both cuts need edit.json');
      const args = [left, right].flatMap(({ edit, cut }) => {
        const shot = edit!.shots.find((s) => s.clipId === a.shot);
        if (!shot) throw Error('Missing shot ' + a.shot);
        return ['-ss', String(shot.startSec), '-t', String(shot.endSec - shot.startSec), '-i', cut.mp4Path];
      });
      const out = path.join(dir, '.montage/tmp', randomUUID() + '.mp4');
      await runFfmpeg([
        ...args,
        '-filter_complex',
        '[0:v]scale=-2:360[l];[1:v]scale=-2:360[r];[l][r]hstack=shortest=1[v];[0:a]aformat=channel_layouts=mono[a];[1:a]aformat=channel_layouts=mono[b];[a][b]join=inputs=2:channel_layout=stereo[o]',
        '-map',
        '[v]',
        '-map',
        '[o]',
        '-shortest',
        out,
      ]);
      const frames = await Promise.all(
        [args.slice(0, 6), args.slice(6)].map(async (input) => {
          const { stdout } = await runFfmpeg([...input, '-an', '-f', 'framemd5', '-']);
          return stdout
            .split('\n')
            .filter((x) => /^\d/.test(x))
            .map((x) => x.split(',').at(-1)?.trim());
        }),
      );
      const changedRanges: number[][] = [];
      for (let i = 0; i < Math.max(...frames.map((f) => f.length)); i++) {
        if (frames[0][i] === frames[1][i]) continue;
        const last = changedRanges.at(-1);
        if (last && last[1] === i) last[1]++;
        else changedRanges.push([i, i + 1]);
      }
      const notes = path.join(dir, '.montage/notes.json');
      const resolvedNotes = fs.existsSync(notes)
        ? read(notes).filter((n: any) => n.cutHash === left.cut.hash && n.resolvedInCutHash === right.cut.hash)
        : [];
      return { out, changedRanges, resolvedNotes, ...diff(left.edit, right.edit) };
    },
  );
  tool(
    'package_release',
    'Bundle an approved delivery, subtitles, chapters, credits and cover candidates locally.',
    z.object({
      slug,
      delivery: hash,
      title: hash,
      hypothesis: hash,
      captioned: z.boolean().default(false),
      pairs: z.array(z.object({ title: hash, cover: z.number().int().nonnegative() })).optional(),
      cohort: z.string().optional(),
    }),
    async (dir, a) => {
      const video = resolveContainedPath(path.join(dir, 'deliveries'), a.delivery);
      const assets = video + '.assets';
      const delivery = read(path.join(assets, 'delivery.json'));
      requireApproval(dir, delivery.hash, delivery.resolution, delivery.profile);
      if (fileDigest(video) !== delivery.sha256) throw Error('Delivery has changed');
      const { cut, root } = artifact(dir, delivery.hash);
      const edit: Edit = read(path.join(assets, 'edit.json'));
      const out = path.join(dir, 'deliveries', 'release-' + randomUUID());
      if (a.pairs?.some((p) => p.cover >= cut.filmstripPaths.length)) throw Error('Cover index out of range');
      if (a.captioned && !edit.captions.length) throw Error('No aligned captions');
      fs.mkdirSync(out);
      fs.copyFileSync(video, path.join(out, path.basename(video)));
      fs.cpSync(assets, path.join(out, 'assets'), { recursive: true });
      if (fs.existsSync(path.join(root, 'review')))
        fs.cpSync(path.join(root, 'review'), path.join(out, 'review'), { recursive: true });
      cut.filmstripPaths.forEach((p, i) => fs.copyFileSync(p, path.join(out, 'cover-' + i + '.png')));
      if (a.captioned) {
        const locale = ScriptSchema.parse(edit.timeline.script).locale;
        await runFfmpeg(
          [
            '-nostdin',
            '-i',
            video,
            '-vf',
            'subtitles=assets/' +
              locale +
              ".srt:force_style='FontSize=18,Outline=2,Shadow=0,MarginV=38,Alignment=2'",
            '-c:v',
            'libx264',
            '-crf',
            '16',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            'captioned.mp4',
          ],
          out,
        );
      }
      const chapters = path.join(assets, 'chapters.txt');
      fs.writeFileSync(
        path.join(out, 'description.txt'),
        [
          a.title,
          fs.existsSync(chapters) ? fs.readFileSync(chapters, 'utf8') : '',
          ...(edit.timeline.script?.credits ?? []),
          ...(edit.timeline.script?.claims ?? []).map((c) => c.source),
        ].join('\n'),
      );
      fs.writeFileSync(path.join(out, 'release.json'), JSON.stringify({ ...a, ...delivery }, null, 2));
      return { out };
    },
  );
  tool(
    'retention_import',
    'Map authorized fractional retention buckets to overlapping shots and events in a local release.',
    z.object({
      slug,
      release: slug,
      durationSec: z.number().positive(),
      youtube: channelQuery.optional(),
      buckets: z
        .array(
          z.object({
            from: z.number().min(0).max(1),
            to: z.number().positive().max(1),
            ratio: z.number().nonnegative(),
          }),
        )
        .min(1)
        .optional(),
    }),
    async (dir, a) => {
      if (!!a.buckets === !!a.youtube) throw Error('Choose buckets or youtube');
      const folder = path.join(dir, 'deliveries', a.release);
      const release = read(path.join(folder, 'release.json'));
      const edit: Edit = read(path.join(folder, 'assets/edit.json'));
      const fps = edit.timeline.project.fps;
      if (Math.abs(a.durationSec - release.probe.durationSec) > 1 / fps)
        throw Error('Published duration differs from release');
      const media = resolveContainedPath(folder, path.basename(release.delivery));
      if (fileDigest(media) !== release.sha256) throw Error('Release media changed');
      const buckets = a.buckets ?? (await audienceRetention(a.youtube!, process.env.YOUTUBE_ANALYTICS_TOKEN));
      const mapped = buckets.map((b, i) => {
        if (b.from >= b.to || (i && buckets[i - 1].to > b.from))
          throw Error('Expected ordered non-overlapping buckets');
        const start = b.from * a.durationSec,
          end = b.to * a.durationSec;
        const shots = edit.shots.filter((s) => s.startSec < end && s.endSec > start);
        const events = shots.flatMap((s) =>
          (edit.events[s.clipId] ?? []).filter((e) => s.startSec + e.sec >= start && s.startSec + e.sec < end),
        );
        return {
          ...b,
          start,
          end,
          shots: shots.map((s) => s.clipId),
          ambiguous: shots.length > 1,
          events,
          delta: i ? b.ratio - buckets[i - 1].ratio : 0,
        };
      });
      const lowest = mapped.reduce((x, y) => (x.delta < y.delta ? x : y));
      const result = {
        hash: release.hash,
        hypothesis: release.hypothesis,
        youtube: a.youtube,
        sha256: release.sha256,
        cohort: release.cohort,
        mapped,
        suggestion:
          lowest.delta < 0
            ? 'Compare a staged reveal at ' +
              lowest.start +
              's with the original in a comprehension test. Attribution is uncertain.'
            : 'No measured decline between supplied buckets.',
      };
      fs.writeFileSync(path.join(folder, 'retention-' + randomUUID() + '.json'), JSON.stringify(result, null, 2));
      return result;
    },
  );
}
