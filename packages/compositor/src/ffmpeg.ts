import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { NormalizedBBox } from '@local-montage/shared';
import { buildAugmentedEnv, resolveFfmpegBin, resolveFfprobeBin } from '@local-montage/shared';

const execFileAsync = promisify(execFile);

let cachedVideoEncoder: string | null = null;
const SAFE_EXPR_RE = /^[0-9a-zA-Z_+\-*/().\s]+$/;

export interface MediaProbe {
  path: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  fps: number;
  hasAudio: boolean;
}

function getFfmpeg(): string {
  const bin = resolveFfmpegBin();
  if (!bin) throw new Error('FFmpeg binary not found. Set FFMPEG_BIN or run npm run doctor.');
  return bin;
}

function getFfprobe(): string {
  const bin = resolveFfprobeBin();
  if (!bin) throw new Error('FFprobe binary not found. Set FFPROBE_BIN or run npm run doctor.');
  return bin;
}

function assertSafeOverlayExpr(val: number | string, axis: string): string {
  const s = String(val).trim();
  if (!SAFE_EXPR_RE.test(s)) {
    throw new Error(`Unsafe overlay ${axis} expression: "${s}"`);
  }
  return s;
}

function buildAtempoChain(tempo: number): string[] {
  const filters: string[] = [];
  let rem = tempo;
  while (rem < 0.5) {
    filters.push('atempo=0.5');
    rem /= 0.5;
  }
  while (rem > 2.0) {
    filters.push('atempo=2.0');
    rem /= 2.0;
  }
  filters.push(`atempo=${rem.toFixed(4)}`);
  return filters;
}

export async function runFfmpeg(args: string[], cwd?:string): Promise<{ stdout: string; stderr: string }> {
  const bin = getFfmpeg();
  const { stdout, stderr } = await execFileAsync(bin, args, {
    cwd,
    env: buildAugmentedEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

export async function selectBestVideoEncoder(): Promise<string> {
  if (cachedVideoEncoder) return cachedVideoEncoder;
  const bin = getFfmpeg();
  const env = buildAugmentedEnv();

  const candidates =
    process.platform === 'darwin'
      ? ['h264_videotoolbox', 'libx264']
      : ['h264_nvenc', 'libx264'];

  for (const enc of candidates) {
    try {
      await execFileAsync(
        bin,
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=0.2:size=256x256:rate=24',
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          enc,
          '-f',
          'null',
          '-',
        ],
        { env, timeout: 10000 },
      );
      cachedVideoEncoder = enc;
      return enc;
    } catch {
      // try next encoder
    }
  }
  cachedVideoEncoder = 'libx264';
  return cachedVideoEncoder;
}

export async function probeMedia(filePath: string): Promise<MediaProbe> {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Media file does not exist: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (stat.size <= 0) {
    throw new Error(`Media file is empty (0 bytes): ${absPath}`);
  }

  const probe = getFfprobe();
  const { stdout } = await execFileAsync(
    probe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', absPath],
    { env: buildAugmentedEnv(), maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  const vStream = (parsed.streams || []).find((s: any) => s.codec_type === 'video');
  const aStream = (parsed.streams || []).find((s: any) => s.codec_type === 'audio');
  const durationSec = Number.parseFloat(parsed.format?.duration || vStream?.duration || aStream?.duration || '0') || 0;

  let fps = 24;
  if (vStream?.avg_frame_rate && vStream.avg_frame_rate.includes('/')) {
    const [num, den] = vStream.avg_frame_rate.split('/').map(Number);
    if (den > 0) fps = num / den;
  }

  return {
    path: absPath,
    sizeBytes: stat.size,
    durationSec,
    width: Number(vStream?.width || 0),
    height: Number(vStream?.height || 0),
    codec: String(vStream?.codec_name || aStream?.codec_name || ''),
    fps,
    hasAudio: Boolean(aStream),
  };
}

export async function pngSequenceToVideo(opts: {
  frameDir: string;
  master?:boolean;
  fps: number;
  outPath: string;
  transparent?: boolean;
  startNumber?: number;
}): Promise<string> {
  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  const pattern = path.join(opts.frameDir, 'frame_%04d.png');
  const startNum = String(opts.startNumber ?? 1);

  if(opts.master){
    await runFfmpeg(['-y','-framerate',String(opts.fps),'-start_number',startNum,'-i',pattern,
      '-c:v','prores_ks','-profile:v','4','-pix_fmt',opts.transparent?'yuva444p10le':'yuv444p10le',opts.outPath]);
    return opts.outPath;
  }
  if (opts.transparent) {
    await runFfmpeg([
      '-y',
      '-framerate',
      String(opts.fps),
      '-start_number',
      startNum,
      '-i',
      pattern,
      '-c:v',
      'libvpx-vp9',
      '-pix_fmt',
      'yuva420p',
      '-b:v',
      '2M',
      opts.outPath,
    ]);
    return opts.outPath;
  }

  const encoder = await selectBestVideoEncoder();
  const encArgs =
    encoder === 'h264_nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '18']
      : encoder === 'h264_videotoolbox'
        ? ['-c:v', 'h264_videotoolbox', '-q:v', '75']
        : ['-c:v', 'libx264', '-crf', '16', '-preset', 'fast'];

  await runFfmpeg([
    '-y',
    '-framerate',
    String(opts.fps),
    '-start_number',
    startNum,
    '-i',
    pattern,
    ...encArgs,
    '-pix_fmt',
    'yuv420p',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-movflags',
    '+faststart',
    opts.outPath,
  ]);
  return opts.outPath;
}

export async function generateToneWav(
  outPath: string,
  durationSec = 3.0,
  freqHz = 220,
  amplitude = 0.08,
): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    '-ac',
    '2',
    '-af',
    `volume=${amplitude},afade=t=in:st=0:d=0.1,afade=t=out:st=${Math.max(0, durationSec - 0.15)}:d=0.15`,
    outPath,
  ]);
  return outPath;
}

export async function extractFramePng(videoPath: string, timestampSec: number, outPath: string): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-ss',
    Math.max(0, timestampSec).toFixed(4),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    outPath,
  ]);
  return outPath;
}

/**
 * Extract exact 0-based frame number cleanly (seeking 0.5 frame early for CFR determinism).
 */
export async function extractExactFramePng(
  videoPath: string,
  frame: number,
  fps: number,
  outPath: string,
): Promise<string> {
  const safeFps = Math.max(1, fps);
  const safeFrame = Math.max(0, Math.floor(frame));
  const seekSec = Math.max(0, (safeFrame + 0.5) / safeFps);
  // Seek slightly before target when frame > 0 and let -ss after -i or exact ts land cleanly
  const preSeek = safeFrame === 0 ? 0 : Math.max(0, (safeFrame - 0.5) / safeFps);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-ss',
    preSeek.toFixed(6),
    '-i',
    videoPath,
    '-vf',
    `select=gte(n\\,${safeFrame === 0 ? 0 : 0})`,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    outPath,
  ]);
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    return extractFramePng(videoPath, seekSec, outPath);
  }
  return outPath;
}

export async function drawAnnotationOnFramePng(
  framePngPath: string,
  bbox: NormalizedBBox,
  _shape: 'rect' | 'ellipse',
  outPath: string,
): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const probe = await probeMedia(framePngPath);
  const imgW = Math.max(2, probe.width);
  const imgH = Math.max(2, probe.height);

  const bx = Math.max(0, Math.min(imgW - 2, Math.round(bbox.x * imgW)));
  const by = Math.max(0, Math.min(imgH - 2, Math.round(bbox.y * imgH)));
  const bw = Math.max(4, Math.min(imgW - bx, Math.round(bbox.w * imgW)));
  const bh = Math.max(4, Math.min(imgH - by, Math.round(bbox.h * imgH)));
  const thickness = Math.max(3, Math.round(Math.min(imgW, imgH) * 0.005));

  await runFfmpeg([
    '-y',
    '-i',
    framePngPath,
    '-vf',
    `drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=0xF59E0B@0.95:t=${thickness}`,
    outPath,
  ]);
  return outPath;
}

export async function extractCroppedRegionPng(
  framePngPath: string,
  bbox: NormalizedBBox,
  outPath: string,
  paddingRatio = 0.15,
): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const probe = await probeMedia(framePngPath);
  const imgW = Math.max(2, probe.width);
  const imgH = Math.max(2, probe.height);

  const padX = bbox.w * paddingRatio;
  const padY = bbox.h * paddingRatio;

  const x0 = Math.max(0, bbox.x - padX);
  const y0 = Math.max(0, bbox.y - padY);
  const x1 = Math.min(1, bbox.x + bbox.w + padX);
  const y1 = Math.min(1, bbox.y + bbox.h + padY);

  const cropW = Math.max(1, Math.min(imgW, Math.ceil((x1 - x0) * imgW)));
  const cropH = Math.max(1, Math.min(imgH, Math.ceil((y1 - y0) * imgH)));
  const cropX = Math.max(0, Math.min(imgW - cropW, Math.floor(x0 * imgW)));
  const cropY = Math.max(0, Math.min(imgH - cropH, Math.floor(y0 * imgH)));

  await runFfmpeg([
    '-y',
    '-i',
    framePngPath,
    '-vf',
    `crop=${cropW}:${cropH}:${cropX}:${cropY}`,
    outPath,
  ]);
  return outPath;
}

export async function downscaleImagePng(srcPng: string, maxWidth: number, outPath: string): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-i',
    srcPng,
    '-vf',
    `scale='min(iw,${maxWidth})':-2`,
    outPath,
  ]);
  return outPath;
}

export async function extractFilmstrip(videoPath: string, count: number, outDir: string): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const info = await probeMedia(videoPath);
  const dur = Math.max(0.2, info.durationSec);
  const paths: string[] = [];
  const total = Math.max(1, count);

  for (let i = 0; i < total; i++) {
    const t = total === 1 ? dur * 0.5 : (dur * (i + 0.5)) / total;
    const outPath = path.join(outDir, `strip_${String(i + 1).padStart(2, '0')}.png`);
    await extractFramePng(videoPath, Math.min(Math.max(0, t), Math.max(0, dur - 0.05)), outPath);
    paths.push(outPath);
  }
  return paths;
}

export interface ResolvedVideoInput {
  id: string;
  filePath: string;
  type: 'video' | 'image';
  durationSec: number;
  inSec?: number;
  transitionIn?: { type: string; durationSec: number };
}

export interface ResolvedOverlayInput {
  id: string;
  filePath: string;
  type: 'video' | 'image';
  startSec: number;
  durationSec: number;
  x: number | string;
  y: number | string;
  opacity: number;
  /** 'frame': scale to fill the timeline frame (full-frame graphics). 'native' (default): keep own size, only shrink if larger. */
  fit?: 'frame' | 'native';
  /** Keep the last frame up to durationSec when the file is shorter. Otherwise the overlay ends with its file. */
  hold?: boolean;
}

/** Scale and position of an overlay. Shared by the final composite and the review matte. */
function placeOverlay(ov: ResolvedOverlayInput, opts: { width: number; height: number; designSize?: { width: number; height: number } }) {
  // Evaluate offsets such as W-w-40 in the timeline's original pixel space.
  const sx = opts.width / (opts.designSize?.width ?? opts.width);
  const sy = opts.height / (opts.designSize?.height ?? opts.height);
  const position = (value: number | string, axis: 'x' | 'y', scale: number) => {
    const expr = assertSafeOverlayExpr(value, axis);
    if (sx === 1 && sy === 1) return expr;
    const design = expr.replace(/\b(W|w|main_w|overlay_w|H|h|main_h|overlay_h)\b/g,
      name => '(' + name + '/' + (name.toLowerCase().endsWith('w') ? sx : sy) + ')');
    return '(' + design + ')*' + scale;
  };
  return {
    x: position(ov.x, 'x', sx),
    y: position(ov.y, 'y', sy),
    scale:
      ov.fit === 'frame'
        ? `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease`
        : `scale='max(1,min(iw*${sx},${opts.width}))':'max(1,min(ih*${sy},${opts.height}))':force_original_aspect_ratio=decrease`,
    alpha: ov.opacity < 0.999 ? `,colorchannelmixer=aa=${ov.opacity.toFixed(3)}` : '',
  };
}

/** Coverage of all overlays at one moment, one byte per pixel: 255 hides the picture, 0 shows it. */
export async function overlayMatte(opts: {
  overlays: ResolvedOverlayInput[];
  width: number;
  height: number;
  designSize?: { width: number; height: number };
  sec: number;
  tempPath: string;
}): Promise<Buffer | null> {
  const { width, height, sec } = opts;
  const inputs: string[] = [];
  const parts: string[] = [];
  let count = 0;
  for (const ov of opts.overlays) {
    let at = sec - ov.startSec;
    if (at < 0 || at >= ov.durationSec) continue;
    if (ov.type === 'video') {
      const { durationSec, fps } = await probeMedia(ov.filePath);
      const last = Math.max(0, durationSec - 1.5 / (fps || 30));
      if (at > last && !ov.hold) continue;
      at = Math.min(at, last);
      if (path.extname(ov.filePath).toLowerCase() === '.webm') inputs.push('-c:v', 'libvpx-vp9');
      inputs.push('-ss', at.toFixed(4));
    }
    inputs.push('-i', ov.filePath);
    const { x, y, scale, alpha } = placeOverlay(ov, opts);
    parts.push(`[${count}:v]${scale},format=gbrap${alpha},setpts=0,split[a${count}][b${count}]`);
    // The same overlay over black and over white: where both agree, it is opaque.
    for (const plate of ['a', 'b'])
      parts.push(`[${plate}p${count}][${plate}${count}]overlay=format=gbrp:x=${x}:y=${y}[${plate}p${count + 1}]`);
    count++;
  }
  if (!count) return null;
  const plate = (color: string, name: string) => `color=${color}:s=${width}x${height}:d=1:r=1,format=gbrp,setpts=0[${name}p0]`;
  try {
    await runFfmpeg([
      '-y', '-v', 'error', ...inputs, '-filter_complex',
      [plate('black', 'a'), plate('white', 'b'), ...parts, `[ap${count}][bp${count}]vstack,format=rgb24[out]`].join(';'),
      '-map', '[out]', '-frames:v', '1', '-f', 'rawvideo', opts.tempPath,
    ]);
    const rgb = fs.readFileSync(opts.tempPath);
    const size = width * height;
    return Buffer.from(Uint8Array.from({ length: size }, (_, i) => 255 - Math.max(0, rgb[3 * (size + i) + 1] - rgb[3 * i + 1])));
  } finally {
    fs.rmSync(opts.tempPath, { force: true });
  }
}

export interface ResolvedAudioInput {
  id: string;
  type: 'music' | 'sfx' | 'voice';
  filePath: string;
  startSec: number;
  durationSec?: number;
  volumeDb: number;
  fadeInSec: number;
  fadeOutSec: number;
  duckUnderVoice?: boolean;
  pitchSemitones?: number;
}

/**
 * How long a clip's transitionIn overlaps the picture before it. Single source of truth for the
 * compositor and for timeline layout (blame, notes) so both place clips at the same times.
 */
export function transitionOverlapSec(
  runningDurSec: number,
  nextClipDurSec: number,
  transitionIn?: { durationSec: number } | null,
): number {
  if (!transitionIn || !(transitionIn.durationSec > 0)) return 0;
  const d = Math.min(transitionIn.durationSec, Math.min(runningDurSec, nextClipDurSec) * 0.45);
  return d > 0.02 ? d : 0;
}

export async function compileTimelineToMp4(opts: {
  width: number;
  height: number;
  fps: number;
  audioSampleRate: number;
  videos: ResolvedVideoInput[];
  profile?: 'web' | 'prores' | 'dnxhr';
  stemDir?: string;
  designSize?: { width: number; height: number };
  overlays: ResolvedOverlayInput[];
  audios: ResolvedAudioInput[];
  outPath: string;
  quality?: 'animatic' | 'draft' | 'final';
}): Promise<{ outPath: string; durationSec: number; encoder: string }> {
  if (opts.videos.length === 0) {
    throw new Error('Cannot compile timeline with zero video clips');
  }

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  const encoder = await selectBestVideoEncoder();

  const inputs: string[] = [];
  const master=opts.profile&&opts.profile!=='web';
  const baseFormat=master?'yuv422p10le':'yuv420p';
  const alphaFormat=master?'yuva422p10le':'yuva420p';
  const filterParts: string[] = [];
  let inputIdx = 0;

  // 1. Add base video inputs
  const baseLabels: string[] = [];
  const baseDurations: number[] = [];

  for (let i = 0; i < opts.videos.length; i++) {
    const v = opts.videos[i];
    if (v.type === 'image') {
      inputs.push('-loop', '1', '-t', v.durationSec.toFixed(4), '-i', v.filePath);
    } else {
      const probed = await probeMedia(v.filePath);
      const available = Math.max(0, probed.durationSec - (v.inSec || 0));
      if (available > 0 && available + 0.08 < v.durationSec) {
        throw new Error(
          `Clip "${v.id}" media duration (${available.toFixed(2)}s after trim) is shorter than requested timeline duration (${v.durationSec.toFixed(2)}s).`,
        );
      }
      if (v.inSec && v.inSec > 0) {
        inputs.push('-ss', v.inSec.toFixed(4));
      }
      inputs.push('-t', v.durationSec.toFixed(4), '-i', v.filePath);
    }

    const label = `vbase${i}`;
    filterParts.push(
      `[${inputIdx}:v]fps=${opts.fps},settb=1/${opts.fps},scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease,pad=${opts.width}:${opts.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=${baseFormat},setpts=PTS-STARTPTS[${label}]`,
    );
    baseLabels.push(`[${label}]`);
    baseDurations.push(v.durationSec);
    inputIdx++;
  }

  // 2. Concatenate or xfade base clips (keeping uniform 1/fps timebase across concat+xfade mixes!)
  let currentVideoLabel: string;
  let totalDuration = 0;

  const hasTransitions = opts.videos.slice(1).some((v) => v.transitionIn && v.transitionIn.durationSec > 0);
  if (opts.videos.length === 1) {
    currentVideoLabel = baseLabels[0];
    totalDuration = baseDurations[0];
  } else if (!hasTransitions) {
    filterParts.push(`${baseLabels.join('')}concat=n=${opts.videos.length}:v=1:a=0,fps=${opts.fps},settb=1/${opts.fps}[vconcat]`);
    currentVideoLabel = '[vconcat]';
    totalDuration = baseDurations.reduce((a, b) => a + b, 0);
  } else {
    let prevLabel = baseLabels[0];
    let runningDur = baseDurations[0];
    for (let i = 1; i < opts.videos.length; i++) {
      const tr = opts.videos[i].transitionIn;
      const trDur = transitionOverlapSec(runningDur, baseDurations[i], tr);
      const outLabel = `[vx${i}]`;
      if (tr && trDur > 0) {
        const offset = Math.max(0, runningDur - trDur);
        filterParts.push(
          `${prevLabel}${baseLabels[i]}xfade=transition=${tr.type}:duration=${trDur.toFixed(4)}:offset=${offset.toFixed(4)},settb=1/${opts.fps}${outLabel}`,
        );
        runningDur = runningDur + baseDurations[i] - trDur;
      } else {
        filterParts.push(
          `${prevLabel}${baseLabels[i]}concat=n=2:v=1:a=0,fps=${opts.fps},settb=1/${opts.fps}${outLabel}`,
        );
        runningDur = runningDur + baseDurations[i];
      }
      prevLabel = outLabel;
    }
    currentVideoLabel = prevLabel;
    totalDuration = runningDur;
  }

  // 3. Apply transparent overlays (preserve native size unless larger than canvas; validate x/y)
  if (opts.overlays.length > 0) {
    filterParts.push(`${currentVideoLabel}format=${alphaFormat}[vmain0]`);
    let prevMain = '[vmain0]';

    for (let i = 0; i < opts.overlays.length; i++) {
      const ov = opts.overlays[i];
      if (ov.type === 'image') {
        inputs.push('-loop', '1', '-t', ov.durationSec.toFixed(4), '-i', ov.filePath);
      } else {
        const ext = path.extname(ov.filePath).toLowerCase();
        if (ext === '.webm') {
          inputs.push('-c:v', 'libvpx-vp9');
        }
        inputs.push('-t', ov.durationSec.toFixed(4), '-i', ov.filePath);
      }

      const ovLabel = `ov${i}`;
      const { x: safeX, y: safeY, scale: ovScale, alpha: alphaFilter } = placeOverlay(ov, opts);
      const hold = ov.hold && ov.type === 'video'
        ? `,tpad=stop_mode=clone:stop_duration=${ov.durationSec.toFixed(4)},trim=duration=${ov.durationSec.toFixed(4)}`
        : '';
      filterParts.push(
        `[${inputIdx}:v]fps=${opts.fps}${hold},${ovScale},format=${alphaFormat}${alphaFilter},setpts=PTS-STARTPTS+${ov.startSec.toFixed(4)}/TB[${ovLabel}]`,
      );

      const nextMain = `[vov${i}]`;
      const endSec = ov.startSec + ov.durationSec;
      filterParts.push(
        `${prevMain}[${ovLabel}]overlay=${master?'format=yuv422p10:':''}x=${safeX}:y=${safeY}:enable='between(t,${ov.startSec.toFixed(4)},${endSec.toFixed(4)})':eof_action=pass${nextMain}`,
      );
      prevMain = nextMain;
      inputIdx++;
    }

    filterParts.push(`${prevMain}format=${baseFormat}[vfinal]`);
    currentVideoLabel = '[vfinal]';
  }

  // 4. Audio mixing (stereo 48kHz normalization, multi-stage atempo, padded sidechain ducking, loudnorm)
  const stemOutputs:string[]=[];
  const stemGroups=new Map<string,string[]>();
  let finalAudioLabel: string;
  if (opts.audios.length > 0) {
    const voiceLabels: string[] = [];
    const duckedLabels: string[] = [];
    const normalLabels: string[] = [];

    for (let i = 0; i < opts.audios.length; i++) {
      const a = opts.audios[i];
      inputs.push('-i', a.filePath);

      let effectiveDur = a.durationSec;
      if (a.fadeOutSec > 0 && !effectiveDur) {
        try {
          const ap = await probeMedia(a.filePath);
          effectiveDur = ap.durationSec > 0 ? ap.durationSec : Math.max(0.1, totalDuration - a.startSec);
        } catch {
          effectiveDur = Math.max(0.1, totalDuration - a.startSec);
        }
      }

      const chain: string[] = [
        `aformat=sample_rates=${opts.audioSampleRate}:channel_layouts=stereo`,
      ];
      if (effectiveDur && effectiveDur > 0) {
        chain.push(`atrim=0:${effectiveDur.toFixed(4)}`);
      }
      chain.push('asetpts=PTS-STARTPTS');

      if (a.pitchSemitones && Math.abs(a.pitchSemitones) > 0.01) {
        const factor = Math.pow(2, a.pitchSemitones / 12);
        const shiftedRate = Math.round(opts.audioSampleRate * factor);
        const tempo = 1 / factor;
        chain.push(
          `asetrate=${shiftedRate}`,
          `aresample=${opts.audioSampleRate}`,
          ...buildAtempoChain(tempo),
        );
      }

      if (Math.abs(a.volumeDb) > 0.01) {
        chain.push(`volume=${a.volumeDb.toFixed(2)}dB`);
      }
      if (a.fadeInSec > 0) {
        chain.push(`afade=t=in:st=0:d=${a.fadeInSec.toFixed(4)}`);
      }
      if (a.fadeOutSec > 0 && effectiveDur) {
        const outStart = Math.max(0, effectiveDur - a.fadeOutSec);
        chain.push(`afade=t=out:st=${outStart.toFixed(4)}:d=${a.fadeOutSec.toFixed(4)}`);
      }

      const delaySamples = Math.max(0, Math.round(a.startSec * opts.audioSampleRate));
      if (delaySamples > 0) {
        chain.push(`adelay=${delaySamples}S:all=1`);
      }
      chain.push(`aformat=sample_rates=${opts.audioSampleRate}:channel_layouts=stereo`);

      const label = `[a_${i}]`;
      if(opts.stemDir){
        const stem='[stem_in_'+i+']';
        const group=stemGroups.get(a.type)??[];
        stemGroups.set(a.type,[...group,stem]);
        filterParts.push(`[${inputIdx}:a]${chain.join(',')},asplit=2${label}${stem}`);
      }else filterParts.push(`[${inputIdx}:a]${chain.join(',')}${label}`);

      if (a.type === 'voice') {
        voiceLabels.push(label);
      } else if (a.duckUnderVoice) {
        duckedLabels.push(label);
      } else {
        normalLabels.push(label);
      }
      inputIdx++;
    }

    if(opts.stemDir){
      fs.mkdirSync(opts.stemDir,{recursive:true});
      for(const [type,labels] of stemGroups){
        const output='[stem_'+type+']';
        const combine=labels.length===1?'':'amix=inputs='+labels.length+':normalize=0,';
        filterParts.push(labels.join('')+combine+'apad=whole_dur='+totalDuration+',atrim=0:'+totalDuration+output);
        stemOutputs.push('-map',output,'-c:a','pcm_f32le',path.join(opts.stemDir,type+'.wav'));
      }
    }
    const mixInputs: string[] = [];

    if (voiceLabels.length > 0 && duckedLabels.length > 0) {
      let voiceMix = voiceLabels[0];
      if (voiceLabels.length > 1) {
        filterParts.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0[avoice]`);
        voiceMix = '[avoice]';
      }
      filterParts.push(`${voiceMix}asplit=2[avoice_sc_raw][avoice_mix]`);
      // Pad sidechain trigger across full timeline so music bed continues after last voice line ends
      filterParts.push(`[avoice_sc_raw]apad=whole_dur=${totalDuration.toFixed(4)},atrim=0:${totalDuration.toFixed(4)}[avoice_sc]`);
      mixInputs.push('[avoice_mix]');

      let musicBed = duckedLabels[0];
      if (duckedLabels.length > 1) {
        filterParts.push(`${duckedLabels.join('')}amix=inputs=${duckedLabels.length}:normalize=0[abed]`);
        musicBed = '[abed]';
      }
      filterParts.push(
        `${musicBed}[avoice_sc]sidechaincompress=threshold=0.04:ratio=6:attack=25:release=350,atrim=0:${totalDuration.toFixed(4)}[aducked]`,
      );
      mixInputs.push('[aducked]', ...normalLabels);
    } else {
      mixInputs.push(...voiceLabels, ...duckedLabels, ...normalLabels);
    }

    const postMix = `apad=whole_dur=${totalDuration.toFixed(4)},atrim=0:${totalDuration.toFixed(4)},loudnorm=I=-16:TP=-1.5:LRA=11,aformat=sample_rates=${opts.audioSampleRate}:channel_layouts=stereo`;
    if (mixInputs.length === 1) {
      filterParts.push(`${mixInputs[0]}${postMix}[afinal]`);
    } else {
      filterParts.push(
        `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=longest:normalize=0,${postMix}[afinal]`,
      );
    }
    finalAudioLabel = '[afinal]';
  } else {
    filterParts.push(`anullsrc=r=${opts.audioSampleRate}:cl=stereo,atrim=0:${totalDuration.toFixed(4)}[afinal]`);
    finalAudioLabel = '[afinal]';
  }

  const crfOrCq = opts.quality === 'final' ? '15' : opts.quality === 'animatic' ? '24' : '19';
  const encArgs =
    encoder === 'h264_nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', crfOrCq]
      : encoder === 'h264_videotoolbox'
        ? ['-c:v', 'h264_videotoolbox', '-q:v', '75']
        : ['-c:v', 'libx264', '-crf', crfOrCq, '-preset', 'fast'];


  const videoArgs = opts.profile==='prores' ? ['-c:v','prores_ks','-profile:v','3'] :
    opts.profile==='dnxhr' ? ['-c:v','dnxhd','-profile:v','dnxhr_hqx'] : encArgs;
  const cmdArgs = [
    '-y',
    ...inputs,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    currentVideoLabel,
    '-map',
    finalAudioLabel,
    ...videoArgs,
    '-pix_fmt',
    master ? 'yuv422p10le' : 'yuv420p',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-r',
    String(opts.fps),
    ...(master ? ['-c:a','pcm_s24le'] : ['-c:a','aac','-b:a','192k']),
    '-t',
    totalDuration.toFixed(4),
    '-movflags',
    '+faststart',
    opts.outPath,
    ...stemOutputs,
  ];

  await runFfmpeg(cmdArgs);
  const probed = await probeMedia(opts.outPath);

  return {
    outPath: opts.outPath,
    durationSec: probed.durationSec,
    encoder: videoArgs[1],
  };
}

export async function measureMix(file:string){
  const {stderr}=await runFfmpeg(['-hide_banner','-nostdin','-nostats','-i',file,'-map','0:a:0',
    '-af','ebur128=peak=true:framelog=verbose','-f','null','-']);
  const summary=stderr.slice(stderr.lastIndexOf('Summary:'));
  const integrated=/I:\s*([-\d.]+) LUFS/.exec(summary);
  const peak=/Peak:\s*([-\d.]+) dBFS/.exec(summary);
  return {integratedLUFS:integrated?Number(integrated[1]):null,truePeakDb:peak?Number(peak[1]):null};
}
