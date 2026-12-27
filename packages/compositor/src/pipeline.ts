import {fileDigest,checkRecording,readEdit,sceneEvents,writeEdit,type LocalEvent} from './edit.js';
import {requireApproval} from './approval.js';
import {withRenderSlot} from './render-slot.js';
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
import { reviewDraft, type DraftReview } from './review.js';
import { renderManim } from './manim.js';
import { BlenderClient, sharedBlenderClient } from './blender-client.js';
import {
  commitTempToCache,
  computeShotCacheKey,
  findCachedShot,
  getCacheDir,
} from './cache.js';
import {
  compileTimelineToMp4,measureMix,
  extractFilmstrip,
  extractFramePng,
  pngSequenceToVideo,
  probeMedia,
  type ResolvedAudioInput,
  type ResolvedOverlayInput,
  type ResolvedVideoInput,
} from './ffmpeg.js';
import { withComposition,hfRender, hfRenderTexture } from './hyperframes.js';
import {
  commitCut, computeTimelineLayout,
  createCutWorktree,
  freezeCut, findLatestCut, changedPathsSinceCut, assertSamePictureInputs,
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
  waitForSlot?: ()=>void;
  /** Runs once the render slot is held, before any work. Throw to stop. */
  onStart?: ()=>void;
  frozenDraft?: string;
  message?: string;
  blenderClient?: BlenderClient;
  commit?: boolean;
  previewEdit?: ReturnType<typeof readEdit>;
  outputOverride?: string;
  profile?: 'web' | 'prores' | 'dnxhr';
  cacheDirRoot?: string;
  audioCacheRoot?: string;
  hfResolutionOverride?: string;
  onProgress?: (progress: number, total: number, message: string) => void;
}

export interface RunCutResult {
  manifest: CutManifest | null;
  review?: DraftReview | { error: string };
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

export function draftSize(width: number, height: number) {
  const scale = Math.min(1, 640 / Math.max(width, height));
  const even = (n: number) => Math.max(2, 2 * Math.round(n * scale / 2));
  return { width: even(width), height: even(height) };
}

async function preflight(projectDir: string, timeline: Timeline) {
  const { video, overlays, audio } = timeline.tracks;
  if (!video.length) throw new Error('Cannot compile timeline with zero video clips');
  const generated = new Set(timeline.textures.map(t => path.resolve(projectDir, t.outputPath)));
  const errors: string[] = [];
  const checked = new Set<string>();
  for(const clip of [...video,...overlays]){
    for(const dep of clip.deps??[]){
      const p=path.resolve(projectDir,dep);
      if(!generated.has(p)&&!fs.existsSync(p))errors.push(clip.id+' missing dependency '+dep);
    }
  }
  for (const input of [...video, ...overlays, ...timeline.textures, ...audio, ...timeline.cues]) {
    if ('dependsOnShotId' in input && input.dependsOnShotId) {
      if (!video.some(v => v.id === input.dependsOnShotId)) errors.push(input.id + ': unknown shot ' + input.dependsOnShotId);
      continue;
    }
    const src = 'sourcePath' in input ? input.sourcePath : input.filePath;
    if (!src) continue;
    const file = path.resolve(projectDir, src);
    if (generated.has(file) && 'sourcePath' in input) continue;
    try {
      if (!fs.existsSync(file)) throw new Error('file not found: ' + src);
      if ('filePath' in input && !checked.has(file)) {
        if (!(await probeMedia(file)).hasAudio) throw new Error('no audio stream');
        checked.add(file);
      }
    } catch (e) {
      errors.push(input.id + ' (' + src + '): ' + String(e));
    }
  }
  if (errors.length) throw new Error('Preflight failed:\n' + errors.join('\n'));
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
      if (tex?.dependsOnShotId && clipById.has(tex.dependsOnShotId)) {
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

export async function renderOrFetchShot(opts: {
  projectDir: string;
  cacheRoot: string;
  timeline: Timeline;
  mode: RenderMode;
  blender: BlenderClient;
  events?: LocalEvent[];
  master?:boolean;
  anchors?:unknown;
  masks?:unknown;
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
  const master=opts.master&&clip.type!=='manim';
  const samples = mode === 'draft' && clip.type === 'blender' ? Math.min(16, clip.samples ?? 16) : clip.samples;
  const { hash, dependencyFiles } = await computeShotCacheKey({
    events: {events:opts.events,anchors:opts.anchors,masks:opts.masks,master:!!master,
      hfResolution:clip.type==='hyperframes'?opts.hfResolutionOverride:undefined},
    shotId: clip.id,
    projectDir,
    sourcePath: clip.sourcePath,
    width,
    height,
    fps,
    mode,
    engine: clip.type === 'manim' ? `MANIM:${clip.scene ?? ''}` : clip.engine || timeline.project.defaultEngine,
    samples,
    plainSource: clip.type === 'manim',
    inSec: clip.inSec,
    outSec: clip.outSec,
    durationSec: clip.durationSec,
    transparent,
    explicitDeps: clip.deps,
    textureDeps: clip.textureDeps,
    textures: timeline.textures,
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
  const ext = master?'.mov':transparent ? '.webm' : '.mp4';
  const finalPath = path.join(cacheDir, `${hash}${ext}`);
  const tempPath = path.join(cacheDir, `.tmp_${hash}_${Date.now()}${ext}`);

  const seqDir = path.join(cacheRoot, '.montage', 'tmp', 'frames', hash);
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
        events: opts.events,
        scene: clip.scene,
        projectDir,
      });
    } else if (clip.type === 'hyperframes') {
      const hfQuality = mode === 'final' ? 'delivery' : 'draft';
      await withComposition(projectDir,absSrc,{events:opts.events,anchors:opts.anchors,masks:opts.masks,fps,width,height},composition=>hfRender(composition, {
        outPath: tempPath,
        quality: hfQuality,
        format: master?'mov':transparent ? 'webm' : 'mp4',
        transparent,
        fps,
        resolution: opts.hfResolutionOverride,
        startSec: clip.inSec,
        endSec: clip.outSec ?? (clip.inSec ? clip.inSec + clip.durationSec : undefined),
      }));
    } else {
      const totalFrames = Math.max(1, Math.round(clip.durationSec * fps));
      const frameStart = clip.inSec !== undefined ? Math.max(1, Math.round(clip.inSec * fps) + 1) : 1;
      const frameEnd = frameStart + totalFrames - 1;
      fs.mkdirSync(seqDir, { recursive: true });

      const rendered = await blender.render({
        params: {events:opts.events??[],master:!!master},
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
        samples,
        outputDir: seqDir,
        resume: true,
        format: 'png_sequence',
        transparent,
      });

      if (rendered.frame_count !== undefined && rendered.frame_count !== totalFrames) {
        throw Error('Incomplete Blender sequence for '+clip.id+': '+rendered.frame_count+' of '+totalFrames);
      }
      await pngSequenceToVideo({
        frameDir: seqDir,master,
        fps,
        outPath: tempPath,
        transparent,
        startNumber: frameStart,
      });
      const masks=path.join(seqDir,'masks.json');
      if(fs.existsSync(masks))fs.copyFileSync(masks,finalPath+'.masks.json');
      const boxes = path.join(seqDir,'picks.json');
      if(fs.existsSync(boxes)) fs.copyFileSync(boxes,finalPath+'.picks.json');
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
    if (clip.type === 'blender') fs.rmSync(seqDir, { recursive: true, force: true });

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

export async function runCut(opts:RunCutOptions):Promise<RunCutResult>{
  return withRenderSlot(async()=>{
    opts.onStart?.();
    const root=path.resolve(opts.projectDir);
    if(opts.previewEdit&&(opts.commit!==false||opts.mode!=='draft')) throw Error('Preview edits require uncommitted drafts');
    if(opts.frozenDraft && opts.mode!=='draft')throw Error('Frozen submissions require draft mode');
    let approvedHash:string|undefined;
    if(opts.mode==='final'){
      const draft=findLatestCut(root,['draft']);
      if(!draft||changedPathsSinceCut(root,draft.hash).length) throw Error('Draft review required before final render');
      const {width,height}=readEdit(root).timeline.project;
      const resolution=(['1080p','4k'] as const).find(r=>{
        const size=computeDeliverySize(width,height,r);
        return width===size.width&&height===size.height;
      });
      if(!resolution)throw Error('Use deliver for a final size different from the design canvas');
      approvedHash=requireApproval(root,draft.hash,resolution,opts.profile);
    }
    if(opts.commit===false&&!approvedHash)return renderSnapshot(opts);
    if(approvedHash&&opts.commit===false)throw Error('Use deliver for an uncommitted final export');
    const frozenHash=opts.frozenDraft??freezeCut(root,opts.message??'Snapshot for cut');
    if(approvedHash)assertSamePictureInputs(root,approvedHash,frozenHash);
    const tree=path.join(root,'.montage','tmp','cut-'+crypto.randomUUID());
    createCutWorktree(root,frozenHash,tree);
    try{
      return await renderSnapshot({...opts,projectDir:tree,artifactRoot:root,frozenHash,
        cacheDirRoot:opts.cacheDirRoot??root,audioCacheRoot:opts.audioCacheRoot??root});
    }finally{removeCutWorktree(root,tree);}
  },opts.waitForSlot);
}

async function renderSnapshot(opts:RunCutOptions & {artifactRoot?:string;frozenHash?:string;target?:{width:number;height:number}}):Promise<RunCutResult>{
  const totalStart = Date.now();
  const projectDir = path.resolve(opts.projectDir);
  const cacheRoot = opts.cacheDirRoot ? path.resolve(opts.cacheDirRoot) : projectDir;
  const audioCacheRoot = opts.audioCacheRoot ? path.resolve(opts.audioCacheRoot) : projectDir;
  const mode: RenderMode = opts.mode || 'draft';
  const blender = opts.blenderClient || sharedBlenderClient;

  const edit=opts.previewEdit??readEdit(projectDir);
  const timeline=structuredClone(edit.timeline);
  const designSize=edit.timeline.project;
  if(opts.target) Object.assign(timeline.project,{width:opts.target.width,height:opts.target.height});
  for(const line of timeline.script?.lines??[]) await checkRecording(projectDir,line);
  const artifactRoot=opts.artifactRoot??projectDir;
  const stageTimingsMs: Record<string, number> = {};
  const totalSteps = timeline.tracks.video.length + timeline.tracks.overlays.length + 2;
  let completedSteps = 0;
  const tickProgress = (msg: string) => {
    completedSteps++;
    opts.onProgress?.(completedSteps, totalSteps, msg);
  };

  emitLiveEvent(artifactRoot, {
    type: 'cut_start',
    projectSlug: timeline.project.slug,
    stage: mode,
    message: opts.message || `${mode} cut`,
  });

  try {
    const cachedShots: string[] = [];
    const renderedShots: string[] = [];
    const shotOutputs = new Map<string, string>();

    // Cuts render in a temporary worktree. Stills and describe read these files from the project.
    const renderTexture = async (tex: TextureSpec) => {
      const made = await renderTextureAsset(projectDir, cacheRoot, tex, timeline.project.fps, shotOutputs);
      const rel = path.relative(projectDir, made);
      if (!opts.frozenHash || !rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
      fs.cpSync(made, path.join(artifactRoot, rel), { recursive: true });
    };
    const orderedClips = topologicalOrderClips(timeline);
    await preflight(projectDir, timeline);
    stageTimingsMs.preflight_ms = Date.now() - totalStart;

    // 1. Pre-render standalone textures (cached)
    const texStart = Date.now();
    const standaloneTextures = (timeline.textures || []).filter((t) => !t.dependsOnShotId);
    const dependentTextures = (timeline.textures || []).filter((t) => Boolean(t.dependsOnShotId));

    for (const tex of standaloneTextures) {
      emitLiveEvent(artifactRoot, {
        type: 'texture_start',
        projectSlug: timeline.project.slug,
        stage: 'texture',
        shotId: tex.id,
      });
      await renderTexture(tex);
      emitLiveEvent(artifactRoot, {
        type: 'texture_done',
        projectSlug: timeline.project.slug,
        stage: 'texture',
        shotId: tex.id,
      });
    }
    stageTimingsMs.textures_pre_ms = Date.now() - texStart;

    // 2. Render video shots in topological dependency order
    const shotsStart = Date.now();
    for (const clip of orderedClips) {
      const res = await renderOrFetchShot({
        projectDir,
        cacheRoot,
        timeline,
        mode,
        blender,
        clip,
        events: sceneEvents(edit, clip.id, 'video'),master:!!opts.profile&&opts.profile!=='web',
        hfResolutionOverride: opts.hfResolutionOverride,
      });
      shotOutputs.set(clip.id, res.filePath);
      for (const tex of dependentTextures) {
        if (tex.dependsOnShotId === clip.id) {
          await renderTexture(tex);
        }
      }
      if (res.cacheHit) cachedShots.push(clip.id);
      else renderedShots.push(clip.id);
      stageTimingsMs[`shot_${clip.id}_ms`] = res.elapsedMs;
      tickProgress(`Shot ${clip.id} (${res.cacheHit ? 'cache hit' : 'rendered'})`);
    }

    // 3. Render overlay clips
    const overlayOutputs = new Map<string, string>();
    const renderOverlay=async(ov:Timeline['tracks']['overlays'][number])=>{
      let anchors,masks;
      if(ov.follow){
        const s=edit.shots.find(s=>s.clipId===ov.follow!.shot);
        const pick=shotOutputs.get(ov.follow.shot)+'.picks.json';
        if(!s||ov.type!=='hyperframes'||!fs.existsSync(pick))throw Error('Missing tracked Blender shot for '+ov.id);
        const boxes=JSON.parse(fs.readFileSync(pick,'utf8'));
        const first=1+Math.round(((timeline.tracks.video.find(v=>v.id===s.clipId)?.inSec??0)+ov.startSec-s.startSec)*timeline.project.fps);
        anchors=Array.from({length:Math.ceil(ov.durationSec*timeline.project.fps)},(_,i)=>
          boxes[first+i]?.find((b:unknown[])=>b[0]===ov.follow!.entity)??null);
        if(ov.follow.mask){
          const file=shotOutputs.get(ov.follow.shot)+'.masks.json';
          if(!fs.existsSync(file))throw Error('Enable scene montage_mask_width for '+ov.follow.shot);
          const rows=JSON.parse(fs.readFileSync(file,'utf8'));
          masks=anchors.map((_,i)=>rows[first+i]??null);
        }
        if(!anchors.some(Boolean))throw Error('No visible anchor for '+ov.follow.entity);
      }
      if (ov.type === 'hyperframes' || ov.type === 'manim') {
        const res = await renderOrFetchShot({
          projectDir,
          cacheRoot,
          timeline,
          mode,
          blender,
          events: sceneEvents(edit, ov.id, 'overlay'),
          anchors,masks,master:!!opts.profile&&opts.profile!=='web',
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
    // Opt in to two workers after profiling. Serialize shared composition directories.
    const ovs=timeline.tracks.overlays;
    for(let i=0;i<ovs.length;){
      const batch=process.env.MONTAGE_OVERLAY_WORKERS==='2'&&ovs[i+1]&&
        path.resolve(projectDir,ovs[i].sourcePath)!==path.resolve(projectDir,ovs[i+1].sourcePath)?2:1;
      const settled=await Promise.allSettled(ovs.slice(i,i+batch).map(renderOverlay));
      for(const result of settled)if(result.status==='rejected')throw result.reason;
      i+=batch;
    }
    stageTimingsMs.shots_total_ms = Date.now() - shotsStart;

    // 4. Resolve audio tracks + cached BYOK cues
    const audioStart = Date.now();
    emitLiveEvent(artifactRoot, {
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
    emitLiveEvent(artifactRoot, {
      type: 'audio_done',
      projectSlug: timeline.project.slug,
      stage: 'audio',
      elapsedMs: stageTimingsMs.audio_ms,
    });
    tickProgress('Audio stems resolved');

    // 5. FFmpeg multi-track compile
    const ffStart = Date.now();
    emitLiveEvent(artifactRoot, {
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

    const held = new Set(timeline.script?.bindings.filter((b) => b.track === 'overlay' && b.until).map((b) => b.id));
    const overlaysInOrder: ResolvedOverlayInput[] = timeline.tracks.overlays.map((ov) => ({
      id: ov.id,
      filePath: overlayOutputs.get(ov.id)!,
      type: ov.type === 'image' ? 'image' : 'video',
      startSec: ov.startSec,
      durationSec: ov.durationSec,
      hold: held.has(ov.id),
      x: ov.x ?? 0,
      y: ov.y ?? 0,
      opacity: ov.opacity ?? 1,
      fit: ov.fit ?? (ov.type === 'hyperframes' || ov.type === 'manim' ? 'frame' : 'native'),
    }));

    const size = mode === 'draft' ? draftSize(timeline.project.width, timeline.project.height) : timeline.project;
    const compiled = await compileTimelineToMp4({
      designSize,
      stemDir:opts.outputOverride&&opts.profile&&opts.profile!=='web'?path.join(rawMp4+'.assets','stems'):undefined,
      profile: opts.profile,
      width: size.width,
      height: size.height,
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
    emitLiveEvent(artifactRoot, {
      type: 'ffmpeg_done',
      projectSlug: timeline.project.slug,
      stage: 'ffmpeg',
      elapsedMs: stageTimingsMs.ffmpeg_ms,
    });
    tickProgress('FFmpeg compile complete');

    const mix=resolvedAudios.length?await measureMix(rawMp4):undefined;
    if(timeline.script?.lines.length&&(!mix||mix.truePeakDb===null||mix.truePeakDb<=-90))throw Error('Silent linked mix');

    // 6. Git commit + immutable cut storage
    let manifest: CutManifest | null = null;
    let finalMp4 = rawMp4;
    let finalPoster = posterPath;
    let finalFilmstrip = filmstripPaths;

    if (opts.commit !== false) {
      manifest = commitCut(artifactRoot, {
        frozenHash:opts.frozenHash,
        message: opts.message || `${mode}: render cut`,
        mode,
        durationSec: compiled.durationSec,
        width: size.width,
        height: size.height,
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

    const editDir=opts.outputOverride?opts.outputOverride+'.assets':path.dirname(finalMp4);
    writeEdit(editDir,edit);
    for (const [i, shot] of edit.shots.entries()){
      const masks=shotOutputs.get(shot.clipId)+'.masks.json';
      if(fs.existsSync(masks))fs.copyFileSync(masks,path.join(editDir,'masks-'+i+'.json'));
    }
    if(mix)fs.writeFileSync(path.join(editDir,'mix.json'),JSON.stringify(mix,null,2));
    let review: RunCutResult['review'];
    if (mode === 'draft') {
      const start = Date.now();
      try {
        const picks = computeTimelineLayout(timeline).videoIntervals.flatMap((interval, i) => {
          const file = shotOutputs.get(interval.clipId)! + '.picks.json';
          const clip = timeline.tracks.video[i];
          if (clip.type !== 'blender' || !fs.existsSync(file)) return [];
          const first = 1 + Math.round((clip.inSec ?? 0) * timeline.project.fps);
          return [{ ...interval, first, boxes: JSON.parse(fs.readFileSync(file, 'utf8')) }];
        });
        if (picks.length) fs.writeFileSync(path.join(path.dirname(finalMp4), 'picks.json'), JSON.stringify(picks));
        review = await reviewDraft(finalMp4, timeline, { overlays: overlaysInOrder, designSize });
      } catch (e) {
        review = {error:String(e)};
      }
      stageTimingsMs.review_ms = Date.now() - start;
      stageTimingsMs.total_ms = Date.now() - totalStart;
    }

    emitLiveEvent(artifactRoot, {
      type: 'cut_done',
      projectSlug: timeline.project.slug,
      stage: mode,
      cutHash: manifest?.hash,
      elapsedMs: stageTimingsMs.total_ms,
    });

    return {
      manifest,
      mp4Path: finalMp4,
      review,
      posterPath: finalPoster,
      filmstripPaths: finalFilmstrip,
      durationSec: compiled.durationSec,
      cachedShots,
      renderedShots,
      stageTimingsMs,
      encoder: compiled.encoder,
    };
  } catch (err: any) {
    emitLiveEvent(artifactRoot, {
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

export async function deliverCut(opts: DeliveryOptions){
  return withRenderSlot(async()=>{
    opts.onStart?.();
    return deliverSnapshot(opts);
  },opts.waitForSlot);
}
interface DeliveryOptions {
  waitForSlot?:()=>void;
  onStart?:()=>void;
  projectDir: string;
  cutHash: string;
  resolution?: '1080p' | '4k';
  profile?: 'web' | 'prores' | 'dnxhr';
  onProgress?: RunCutOptions['onProgress'];
  outPath?: string;
  blenderClient?: BlenderClient;
}
async function deliverSnapshot(opts:DeliveryOptions): Promise<{
  outPath: string;
  probe: Awaited<ReturnType<typeof probeMedia>>;
  stageTimingsMs: Record<string, number>;
  cachedShots: string[];
  renderedShots: string[];
}> {
  const projectDir = path.resolve(opts.projectDir);
  const resPreset = opts.resolution || '1080p';
  const worktreeDir = path.join(projectDir, '.montage', 'tmp', `deliver_${Date.now()}`);
  const approved=requireApproval(projectDir,opts.cutHash,resPreset,opts.profile);
  const resolvedHash = createCutWorktree(projectDir, approved, worktreeDir);

  try {
    const edit=readEdit(worktreeDir);
    const tl=edit.timeline;
    const target = computeDeliverySize(tl.project.width, tl.project.height, resPreset);
    const hfResPreset=target.hfPreset;
    const approvedEditPath=path.join(projectDir,'.montage/cuts',approved,'edit.json');
    if(fs.existsSync(approvedEditPath)){
      const prior=JSON.parse(fs.readFileSync(approvedEditPath,'utf8'));
      if(JSON.stringify([prior.shots,prior.events,prior.words])!==JSON.stringify([edit.shots,edit.events,edit.words]))
        throw Error('Resolved timing has changed. Review a new draft before delivery.');
    }

    const deliveriesDir = path.join(projectDir, 'deliveries');
    fs.mkdirSync(deliveriesDir, { recursive: true });
    const ext = opts.profile && opts.profile!=='web' ? '_'+opts.profile+'.mov' : '.mp4';
    if (opts.outPath && ext!=='.mp4' && !opts.outPath.toLowerCase().endsWith('.mov')) throw Error('Master profiles require .mov');
    const finalOut = opts.outPath
      ? path.resolve(opts.outPath)
      : path.join(deliveriesDir, `${tl.project.slug}_${resolvedHash}_${resPreset}${ext}`);

    const res = await renderSnapshot({
      target,artifactRoot:projectDir,
      projectDir: worktreeDir,
      mode: 'final',
      commit: false,
      outputOverride: finalOut,
      profile: opts.profile,
      onProgress: opts.onProgress,
      cacheDirRoot: projectDir,
      audioCacheRoot: projectDir,
      hfResolutionOverride: hfResPreset,
      blenderClient: opts.blenderClient,
    });
    const probe = await probeMedia(res.mp4Path);
    if (probe.width !== target.width || probe.height !== target.height || Math.abs(probe.fps - tl.project.fps) > .01 ||
        Math.abs(probe.durationSec - edit.totalDurationSec) > Math.max(.15, 2 / tl.project.fps) ||
        ((tl.tracks.audio.length || tl.cues.length) && !probe.hasAudio)) {
      throw new Error('Delivery validation failed: ' + JSON.stringify(probe));
    }
    fs.writeFileSync(res.mp4Path+'.assets/delivery.json',JSON.stringify({sha256:fileDigest(res.mp4Path),hash:approved,resolution:resPreset,profile:opts.profile??'web',locale:tl.script?.locale,probe},null,2));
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
