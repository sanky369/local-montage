import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  TimelineSchema,
  type CutManifest,
  type LiveRenderEvent,
  type RenderMode,
  type TextureSpec,
  type Timeline,
} from '@local-montage/shared';
import { resolveAudioCueFile } from './audio.js';
import { renderManim } from './manim.js';
import { BlenderClient, sharedBlenderClient } from './blender-client.js';
import {
  commitTempToCache,
  computeShotCacheKey,
  findCachedShot,
  getCacheDir,
} from './cache.js';
import {
  compileTimelineToMp4,
  extractFilmstrip,
  extractFramePng,
  pngSequenceToVideo,
  probeMedia,
  type ResolvedAudioInput,
  type ResolvedOverlayInput,
  type ResolvedVideoInput,
} from './ffmpeg.js';
import { hfRender, hfRenderTexture } from './hyperframes.js';
import {
  commitCut,
  createCutWorktree,
  ensureProjectGitRepo,
  removeCutWorktree,
} from './versioning.js';

export const renderEventBus = new EventEmitter();

function emitLiveEvent(projectDir: string, ev: Omit<LiveRenderEvent, 'timestamp'>): void {
  const full: LiveRenderEvent = {
    ...ev,
    timestamp: new Date().toISOString(),
  };
  renderEventBus.emit('event', full);

  try {
    const statusDir = path.join(projectDir, '.montage');
    fs.mkdirSync(statusDir, { recursive: true });
    const statusPath = path.join(statusDir, 'live-status.json');
    let history: LiveRenderEvent[] = [];
    if (fs.existsSync(statusPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        if (Array.isArray(parsed.events)) history = parsed.events.slice(-40);
      } catch {
        // ignore
      }
    }
    history.push(full);
    fs.writeFileSync(
      statusPath,
      JSON.stringify({ updatedAt: full.timestamp, latest: full, events: history }, null, 2),
      'utf8',
    );
  } catch {
    // non-fatal
  }
}

export interface RunCutOptions {
  projectDir: string;
  mode?: RenderMode;
  message?: string;
  blenderClient?: BlenderClient;
  commit?: boolean;
  outputOverride?: string;
  cacheDirRoot?: string;
  audioCacheRoot?: string;
  hfResolutionOverride?: string;
  onProgress?: (progress: number, total: number, message: string) => void;
}

export interface RunCutResult {
  manifest: CutManifest | null;
  mp4Path: string;
  posterPath: string;
  filmstripPaths: string[];
  durationSec: number;
  cachedShots: string[];
  renderedShots: string[];
  stageTimingsMs: Record<string, number>;
  encoder: string;
}

function hashDirectoryOrFile(target: string): string {
  const h = crypto.createHash('sha256');
  const walk = (p: string) => {
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.hyperframes') || e.name === 'node_modules') continue;
        walk(path.join(p, e.name));
      }
    } else {
      h.update(path.basename(p) + ':');
      h.update(fs.readFileSync(p));
    }
  };
  walk(target);
  return h.digest('hex').slice(0, 20);
}

async function renderTextureAsset(
  projectDir: string,
  cacheRoot: string,
  tex: TextureSpec,
  projectFps: number,
  renderedShotOutputs: Map<string, string>,
): Promise<string> {
  const absOut = path.isAbsolute(tex.outputPath) ? tex.outputPath : path.resolve(projectDir, tex.outputPath);
  const absSrc = path.isAbsolute(tex.sourcePath) ? tex.sourcePath : path.resolve(projectDir, tex.sourcePath);

  if (tex.type === 'shot_mp4') {
    const shotFile = tex.dependsOnShotId ? renderedShotOutputs.get(tex.dependsOnShotId) : absSrc;
    if (!shotFile || !fs.existsSync(shotFile)) {
      throw new Error(`Texture "${tex.id}" depends on shot output that does not exist: ${tex.dependsOnShotId || absSrc}`);
    }
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.copyFileSync(shotFile, absOut);
    return absOut;
  }

  if (tex.type === 'svg') {
    throw new Error(
      `Texture "${tex.id}" has type "svg" (${tex.sourcePath}): Blender cannot load raw SVG as a raster ImageTexture. Render it via HyperFrames (type: "hyperframes") or provide a PNG.`,
    );
  }

  if (tex.type === 'hyperframes') {
    const srcHash = hashDirectoryOrFile(absSrc);
    const texKey = crypto
      .createHash('sha256')
      .update(JSON.stringify({ id: tex.id, srcHash, format: tex.format, atSec: tex.atSec ?? 0.5, fps: projectFps }))
      .digest('hex')
      .slice(0, 20);
    const cacheDir = getCacheDir(cacheRoot);
    const ext = tex.format === 'mp4' ? '.mp4' : '.png';
    const cachedTex = path.join(cacheDir, `tex_${texKey}${ext}`);

    if (tex.format !== 'png_sequence' && fs.existsSync(cachedTex) && fs.statSync(cachedTex).size > 0) {
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.copyFileSync(cachedTex, absOut);
      return absOut;
    }

    await hfRenderTexture(absSrc, {
      outPath: absOut,
      format: tex.format,
      atSec: tex.atSec ?? 0.5,
      quality: 'looks',
      fps: projectFps,
    });
    if (tex.format !== 'png_sequence' && fs.existsSync(absOut)) {
      fs.copyFileSync(absOut, cachedTex);
    }
    return absOut;
  }

  if (!fs.existsSync(absSrc)) {
    throw new Error(`Texture source not found: ${absSrc}`);
  }
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.copyFileSync(absSrc, absOut);
  return absOut;
}

function topologicalOrderClips(timeline: Timeline): Timeline['tracks']['video'] {
  const clips = timeline.tracks.video;
  const clipById = new Map(clips.map((c) => [c.id, c]));
  const texById = new Map((timeline.textures || []).map((t) => [t.id, t]));
  const texByOutput = new Map((timeline.textures || []).map((t) => [t.outputPath.replace(/\\/g, '/'), t]));

  const depsOf = new Map<string, Set<string>>();
  for (const c of clips) {
    const dset = new Set<string>();
    for (const tRef of c.textureDeps || []) {
      const tex = texById.get(tRef) || texByOutput.get(tRef.replace(/\\/g, '/'));
      if (tex?.dependsOnShotId && clipById.has(tex.dependsOnShotId) && tex.dependsOnShotId !== c.id) {
        dset.add(tex.dependsOnShotId);
      }
    }
    depsOf.set(c.id, dset);
  }

  const ordered: Timeline['tracks']['video'] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(`Cyclic shot_mp4 texture dependency involving shot "${id}"`);
    }
    visiting.add(id);
    for (const depId of depsOf.get(id) || []) {
      visit(depId);
    }
    visiting.delete(id);
    visited.add(id);
    const clip = clipById.get(id);
    if (clip) ordered.push(clip);
  };

  for (const c of clips) visit(c.id);
  return ordered;
}

async function renderOrFetchShot(opts: {
  projectDir: string;
  cacheRoot: string;
  timeline: Timeline;
  mode: RenderMode;
  blender: BlenderClient;
  clip: Timeline['tracks']['video'][number];
  hfResolutionOverride?: string;
}): Promise<{ filePath: string; cacheHit: boolean; elapsedMs: number; hash: string }> {
  const t0 = Date.now();
  const { projectDir, cacheRoot, timeline, mode, blender, clip } = opts;
  const { width, height, fps } = timeline.project;
  const absSrc = path.isAbsolute(clip.sourcePath) ? clip.sourcePath : path.resolve(projectDir, clip.sourcePath);

  if (clip.type === 'footage' || clip.type === 'image') {
    if (!fs.existsSync(absSrc)) {
      throw new Error(`Media clip "${clip.id}" not found: ${absSrc}`);
    }
    return { filePath: absSrc, cacheHit: true, elapsedMs: Date.now() - t0, hash: 'static' };
  }

  const transparent = Boolean(clip.transparent);
  const { hash, dependencyFiles } = await computeShotCacheKey({
    shotId: clip.id,
    projectDir,
    sourcePath: clip.sourcePath,
    width,
    height,
    fps,
    mode,
    engine: clip.type === 'manim' ? `MANIM:${clip.scene ?? ''}` : clip.engine || timeline.project.defaultEngine,
    samples: clip.samples,
    plainSource: clip.type === 'manim',
    inSec: clip.inSec,
    outSec: clip.outSec,
    durationSec: clip.durationSec,
    transparent,
    explicitDeps: clip.deps,
    textureDeps: clip.textureDeps,
    blenderClient: clip.type === 'blender' ? blender : undefined,
  });

  const cached = findCachedShot(cacheRoot, hash);
  if (cached) {
    emitLiveEvent(projectDir, {
      type: 'shot_cache_hit',
      projectSlug: timeline.project.slug,
      stage: clip.type,
      shotId: clip.id,
      cacheStatus: 'hit',
      elapsedMs: 0,
    });
    return { filePath: cached, cacheHit: true, elapsedMs: 0, hash };
  }

  emitLiveEvent(projectDir, {
    type: 'shot_render_start',
    projectSlug: timeline.project.slug,
    stage: clip.type,
    shotId: clip.id,
    cacheStatus: 'miss',
  });

  const cacheDir = getCacheDir(cacheRoot);
  const ext = transparent ? '.webm' : '.mp4';
  const finalPath = path.join(cacheDir, `${hash}${ext}`);
  const tempPath = path.join(cacheDir, `.tmp_${hash}_${Date.now()}${ext}`);

  try {
    if (clip.type === 'manim') {
      await renderManim(absSrc, {
        outPath: tempPath,
        width,
        height,
        fps,
        durationSec: clip.durationSec,
        transparent,
        mode,
        scene: clip.scene,
        projectDir,
      });
    } else if (clip.type === 'hyperframes') {
      const hfQuality = mode === 'final' ? 'delivery' : 'draft';
      await hfRender(absSrc, {
        outPath: tempPath,
        quality: hfQuality,
        format: transparent ? 'webm' : 'mp4',
        transparent,
        fps,
        resolution: opts.hfResolutionOverride,
        startSec: clip.inSec,
        endSec: clip.outSec ?? (clip.inSec ? clip.inSec + clip.durationSec : undefined),
      });
    } else {
      const totalFrames = Math.max(1, Math.round(clip.durationSec * fps));
      const frameStart = clip.inSec !== undefined ? Math.max(1, Math.round(clip.inSec * fps) + 1) : 1;
      const frameEnd = frameStart + totalFrames - 1;
      const seqDir = path.join(projectDir, '.montage', 'tmp', `seq_${hash}_${Date.now()}`);
      fs.rmSync(seqDir, { recursive: true, force: true });
      fs.mkdirSync(seqDir, { recursive: true });

      try {
        await blender.render({
          scriptPath: absSrc,
          shotId: clip.id,
          projectDir,
          clean: true,
          frameStart,
          frameEnd,
          quality: mode,
          engine: clip.engine || timeline.project.defaultEngine,
          width,
          height,
          fps,
          samples: clip.samples,
          outputDir: seqDir,
          format: 'png_sequence',
          transparent,
        });

        await pngSequenceToVideo({
          frameDir: seqDir,
          fps,
          outPath: tempPath,
          transparent,
          startNumber: frameStart,
        });
      } finally {
        fs.rmSync(seqDir, { recursive: true, force: true });
      }
    }

    const elapsedMs = Date.now() - t0;
    await commitTempToCache(tempPath, finalPath, cacheRoot, hash, {
      shotId: clip.id,
      type: clip.type,
      mode,
      renderedAt: new Date().toISOString(),
      elapsedMs,
      dependencyFiles,
    });

    emitLiveEvent(projectDir, {
      type: 'shot_render_done',
      projectSlug: timeline.project.slug,
      stage: clip.type,
      shotId: clip.id,
      cacheStatus: 'miss',
      elapsedMs,
    });

    return { filePath: finalPath, cacheHit: false, elapsedMs, hash };
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

export async function runCut(opts: RunCutOptions): Promise<RunCutResult> {
  const totalStart = Date.now();
  const projectDir = path.resolve(opts.projectDir);
  const cacheRoot = opts.cacheDirRoot ? path.resolve(opts.cacheDirRoot) : projectDir;
  const audioCacheRoot = opts.audioCacheRoot ? path.resolve(opts.audioCacheRoot) : projectDir;
  const mode: RenderMode = opts.mode || 'draft';
  const blender = opts.blenderClient || sharedBlenderClient;

  if (opts.commit !== false) {
    ensureProjectGitRepo(projectDir);
  }
  const timelinePath = path.join(projectDir, 'timeline.json');
  if (!fs.existsSync(timelinePath)) {
    throw new Error(`timeline.json not found in ${projectDir}`);
  }
  const timeline = TimelineSchema.parse(JSON.parse(fs.readFileSync(timelinePath, 'utf8')));
  const stageTimingsMs: Record<string, number> = {};
  const totalSteps = timeline.tracks.video.length + timeline.tracks.overlays.length + 2;
  let completedSteps = 0;
  const tickProgress = (msg: string) => {
    completedSteps++;
    opts.onProgress?.(completedSteps, totalSteps, msg);
  };

  emitLiveEvent(projectDir, {
    type: 'cut_start',
    projectSlug: timeline.project.slug,
    stage: mode,
    message: opts.message || `${mode} cut`,
  });

  try {
    const cachedShots: string[] = [];
    const renderedShots: string[] = [];
    const shotOutputs = new Map<string, string>();

    // 1. Pre-render standalone textures (cached)
    const texStart = Date.now();
    const standaloneTextures = (timeline.textures || []).filter((t) => !t.dependsOnShotId);
    const dependentTextures = (timeline.textures || []).filter((t) => Boolean(t.dependsOnShotId));

    for (const tex of standaloneTextures) {
      emitLiveEvent(projectDir, {
        type: 'texture_start',
        projectSlug: timeline.project.slug,
        stage: 'texture',
        shotId: tex.id,
      });
      await renderTextureAsset(projectDir, cacheRoot, tex, timeline.project.fps, shotOutputs);
      emitLiveEvent(projectDir, {
        type: 'texture_done',
        projectSlug: timeline.project.slug,
        stage: 'texture',
        shotId: tex.id,
      });
    }
    stageTimingsMs.textures_pre_ms = Date.now() - texStart;

    // 2. Render video shots in topological dependency order
    const shotsStart = Date.now();
    const orderedClips = topologicalOrderClips(timeline);

    for (const clip of orderedClips) {
      for (const dtex of dependentTextures) {
        if (dtex.dependsOnShotId && shotOutputs.has(dtex.dependsOnShotId)) {
          await renderTextureAsset(projectDir, cacheRoot, dtex, timeline.project.fps, shotOutputs);
        }
      }

      const res = await renderOrFetchShot({
        projectDir,
        cacheRoot,
        timeline,
        mode,
        blender,
        clip,
        hfResolutionOverride: opts.hfResolutionOverride,
      });
      shotOutputs.set(clip.id, res.filePath);
      if (res.cacheHit) cachedShots.push(clip.id);
      else renderedShots.push(clip.id);
      stageTimingsMs[`shot_${clip.id}_ms`] = res.elapsedMs;
      tickProgress(`Shot ${clip.id} (${res.cacheHit ? 'cache hit' : 'rendered'})`);
    }

    // 3. Render overlay clips
    const overlayOutputs = new Map<string, string>();
    for (const ov of timeline.tracks.overlays) {
      if (ov.type === 'hyperframes' || ov.type === 'manim') {
        const res = await renderOrFetchShot({
          projectDir,
          cacheRoot,
          timeline,
          mode,
          blender,
          clip: {
            id: ov.id,
            type: ov.type,
            sourcePath: ov.sourcePath,
            scene: ov.scene,
            startSec: ov.startSec,
            durationSec: ov.durationSec,
            deps: ov.deps,
            transparent: ov.transparent,
          },
          hfResolutionOverride: opts.hfResolutionOverride,
        });
        overlayOutputs.set(ov.id, res.filePath);
        if (res.cacheHit) cachedShots.push(ov.id);
        else renderedShots.push(ov.id);
        stageTimingsMs[`overlay_${ov.id}_ms`] = res.elapsedMs;
      } else {
        const absOv = path.isAbsolute(ov.sourcePath) ? ov.sourcePath : path.resolve(projectDir, ov.sourcePath);
        if (!fs.existsSync(absOv)) throw new Error(`Overlay asset not found: ${absOv}`);
        overlayOutputs.set(ov.id, absOv);
      }
      tickProgress(`Overlay ${ov.id}`);
    }
    stageTimingsMs.shots_total_ms = Date.now() - shotsStart;

    // 4. Resolve audio tracks + cached BYOK cues
    const audioStart = Date.now();
    emitLiveEvent(projectDir, {
      type: 'audio_start',
      projectSlug: timeline.project.slug,
      stage: 'audio',
    });

    const resolvedAudios: ResolvedAudioInput[] = [];
    for (const a of timeline.tracks.audio) {
      const absA = path.isAbsolute(a.filePath) ? a.filePath : path.resolve(projectDir, a.filePath);
      if (!fs.existsSync(absA)) throw new Error(`Audio file not found: ${absA}`);
      resolvedAudios.push({
        id: a.id,
        type: a.type,
        filePath: absA,
        startSec: a.startSec,
        durationSec: a.durationSec,
        volumeDb: a.volumeDb,
        fadeInSec: a.fadeInSec,
        fadeOutSec: a.fadeOutSec,
        duckUnderVoice: a.duckUnderVoice,
        pitchSemitones: a.pitchSemitones,
      });
    }

    for (const cue of timeline.cues || []) {
      const resolvedPath = await resolveAudioCueFile(projectDir, cue, audioCacheRoot);
      if (resolvedPath) {
        resolvedAudios.push({
          id: cue.id,
          type: cue.type,
          filePath: resolvedPath,
          startSec: cue.startSec,
          durationSec: cue.durationSec,
          volumeDb: cue.volumeDb,
          fadeInSec: cue.fadeInSec,
          fadeOutSec: cue.fadeOutSec,
          duckUnderVoice: cue.duckUnderVoice,
          pitchSemitones: cue.pitchSemitones,
        });
      }
    }
    stageTimingsMs.audio_ms = Date.now() - audioStart;
    emitLiveEvent(projectDir, {
      type: 'audio_done',
      projectSlug: timeline.project.slug,
      stage: 'audio',
      elapsedMs: stageTimingsMs.audio_ms,
    });
    tickProgress('Audio stems resolved');

    // 5. FFmpeg multi-track compile
    const ffStart = Date.now();
    emitLiveEvent(projectDir, {
      type: 'ffmpeg_start',
      projectSlug: timeline.project.slug,
      stage: 'ffmpeg',
    });

    const tmpOutDir = path.join(projectDir, '.montage', 'tmp', `cut_${Date.now()}`);
    fs.mkdirSync(tmpOutDir, { recursive: true });
    const rawMp4 = opts.outputOverride || path.join(tmpOutDir, 'cut.mp4');

    const videosInOrder: ResolvedVideoInput[] = timeline.tracks.video.map((v) => ({
      id: v.id,
      filePath: shotOutputs.get(v.id)!,
      type: v.type === 'image' ? 'image' : 'video',
      durationSec: v.durationSec,
      inSec: v.type === 'footage' ? v.inSec : undefined,
      transitionIn: v.transitionIn,
    }));

    const overlaysInOrder: ResolvedOverlayInput[] = timeline.tracks.overlays.map((ov) => ({
      id: ov.id,
      filePath: overlayOutputs.get(ov.id)!,
      type: ov.type === 'image' ? 'image' : 'video',
      startSec: ov.startSec,
      durationSec: ov.durationSec,
      x: ov.x ?? 0,
      y: ov.y ?? 0,
      opacity: ov.opacity ?? 1,
      fit: ov.fit ?? (ov.type === 'hyperframes' || ov.type === 'manim' ? 'frame' : 'native'),
    }));

    const compiled = await compileTimelineToMp4({
      width: timeline.project.width,
      height: timeline.project.height,
      fps: timeline.project.fps,
      audioSampleRate: timeline.project.audioSampleRate,
      videos: videosInOrder,
      overlays: overlaysInOrder,
      audios: resolvedAudios,
      outPath: rawMp4,
      quality: mode,
    });

    const posterPath = path.join(tmpOutDir, 'poster.png');
    await extractFramePng(rawMp4, Math.min(0.5, Math.max(0, compiled.durationSec * 0.25)), posterPath);
    const filmstripPaths = await extractFilmstrip(rawMp4, 4, path.join(tmpOutDir, 'filmstrip'));

    stageTimingsMs.ffmpeg_ms = Date.now() - ffStart;
    stageTimingsMs.total_ms = Date.now() - totalStart;
    emitLiveEvent(projectDir, {
      type: 'ffmpeg_done',
      projectSlug: timeline.project.slug,
      stage: 'ffmpeg',
      elapsedMs: stageTimingsMs.ffmpeg_ms,
    });
    tickProgress('FFmpeg compile complete');

    // 6. Git commit + immutable cut storage
    let manifest: CutManifest | null = null;
    let finalMp4 = rawMp4;
    let finalPoster = posterPath;
    let finalFilmstrip = filmstripPaths;

    if (opts.commit !== false) {
      manifest = commitCut(projectDir, {
        message: opts.message || `${mode}: render cut`,
        mode,
        durationSec: compiled.durationSec,
        width: timeline.project.width,
        height: timeline.project.height,
        fps: timeline.project.fps,
        renderedMp4Path: rawMp4,
        posterPath,
        filmstripPaths,
        cachedShots,
        renderedShots,
        stageTimingsMs,
      });
      finalMp4 = manifest.mp4Path;
      finalPoster = manifest.posterPath;
      finalFilmstrip = manifest.filmstripPaths;
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }

    emitLiveEvent(projectDir, {
      type: 'cut_done',
      projectSlug: timeline.project.slug,
      stage: mode,
      cutHash: manifest?.hash,
      elapsedMs: stageTimingsMs.total_ms,
    });

    return {
      manifest,
      mp4Path: finalMp4,
      posterPath: finalPoster,
      filmstripPaths: finalFilmstrip,
      durationSec: compiled.durationSec,
      cachedShots,
      renderedShots,
      stageTimingsMs,
      encoder: compiled.encoder,
    };
  } catch (err: any) {
    emitLiveEvent(projectDir, {
      type: 'cut_error',
      projectSlug: timeline.project.slug,
      stage: mode,
      message: err?.message || String(err),
    });
    throw err;
  }
}

/**
 * Delivery frame size for a timeline. The picture keeps its own aspect ratio and is fitted inside
 * the 1080p / 4k box (1920x1080 or 3840x2160, turned upright for portrait). HyperFrames only has
 * presets for 16:9, 9:16 and 1:1, so any other shape renders at the composition's own size
 * (hfPreset undefined) and the compositor scales it to the frame.
 */
export function computeDeliverySize(
  srcWidth: number,
  srcHeight: number,
  resolution: '1080p' | '4k',
): { width: number; height: number; hfPreset: string | undefined } {
  const long = resolution === '4k' ? 3840 : 1920;
  const short = resolution === '4k' ? 2160 : 1080;
  const ratio = srcWidth / srcHeight;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  const is4k = resolution === '4k';

  if (near(ratio, 1)) return { width: short, height: short, hfPreset: is4k ? '4k-square' : 'square' };
  if (near(ratio, 16 / 9)) return { width: long, height: short, hfPreset: is4k ? '4k' : '1080p' };
  if (near(ratio, 9 / 16)) return { width: short, height: long, hfPreset: is4k ? 'portrait-4k' : 'portrait' };

  const boxW = ratio > 1 ? long : short;
  const boxH = ratio > 1 ? short : long;
  const scale = Math.min(boxW / srcWidth, boxH / srcHeight);
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return { width: even(srcWidth * scale), height: even(srcHeight * scale), hfPreset: undefined };
}

export async function deliverCut(opts: {
  projectDir: string;
  cutHash: string;
  resolution?: '1080p' | '4k';
  outPath?: string;
  blenderClient?: BlenderClient;
}): Promise<{
  outPath: string;
  probe: Awaited<ReturnType<typeof probeMedia>>;
  stageTimingsMs: Record<string, number>;
  cachedShots: string[];
  renderedShots: string[];
}> {
  const projectDir = path.resolve(opts.projectDir);
  const resPreset = opts.resolution || '1080p';
  const worktreeDir = path.join(projectDir, '.montage', 'tmp', `deliver_${Date.now()}`);
  const resolvedHash = createCutWorktree(projectDir, opts.cutHash, worktreeDir);

  try {
    const tlPath = path.join(worktreeDir, 'timeline.json');
    const tl = TimelineSchema.parse(JSON.parse(fs.readFileSync(tlPath, 'utf8')));
    const target = computeDeliverySize(tl.project.width, tl.project.height, resPreset);
    tl.project.width = target.width;
    tl.project.height = target.height;
    const hfResPreset = target.hfPreset;
    fs.writeFileSync(tlPath, JSON.stringify(tl, null, 2), 'utf8');

    const deliveriesDir = path.join(projectDir, 'deliveries');
    fs.mkdirSync(deliveriesDir, { recursive: true });
    const finalOut = opts.outPath
      ? path.resolve(opts.outPath)
      : path.join(deliveriesDir, `${tl.project.slug}_${resolvedHash}_${resPreset}.mp4`);

    const res = await runCut({
      projectDir: worktreeDir,
      mode: 'final',
      commit: false,
      outputOverride: finalOut,
      cacheDirRoot: projectDir,
      audioCacheRoot: projectDir,
      hfResolutionOverride: hfResPreset,
      blenderClient: opts.blenderClient,
    });
    const probe = await probeMedia(res.mp4Path);
    return {
      outPath: res.mp4Path,
      probe,
      stageTimingsMs: res.stageTimingsMs,
      cachedShots: res.cachedShots,
      renderedShots: res.renderedShots,
    };
  } finally {
    removeCutWorktree(projectDir, worktreeDir);
  }
}
