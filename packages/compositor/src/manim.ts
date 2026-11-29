import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildAugmentedEnv, resolveFfmpegBin, resolveManimPython } from '@local-montage/shared';

const execFileAsync = promisify(execFile);

function findFile(dir: string, ext: string): string | null {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(p, ext);
      if (hit) return hit;
    } else if (entry.name.endsWith(ext) && !entry.name.includes('partial_movie')) {
      return p;
    }
  }
  return null;
}

/**
 * Render a Manim scene file to a clip of exactly `durationSec`: held on its last frame if the
 * animation is shorter, trimmed if longer. Transparent renders are VP9 WebM with alpha, ready to
 * layer as an overlay; opaque renders are H.264 MP4.
 */
export async function renderManim(
  scriptPath: string,
  opts: {
    outPath: string;
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    transparent: boolean;
    mode: 'animatic' | 'draft' | 'final';
    scene?: string;
  },
): Promise<{ outPath: string; sourceDurationSec: number }> {
  const python = resolveManimPython();
  if (!python) {
    throw new Error('Manim is not installed. Run: npm run doctor -- --fix (or set MANIM_PYTHON in .env)');
  }
  const ffmpeg = resolveFfmpegBin();
  if (!ffmpeg) throw new Error('FFmpeg not found (needed to finish Manim clips)');

  const absScript = path.resolve(scriptPath);
  const absOut = path.resolve(opts.outPath);
  // Draft/animatic cuts render at half size; the compositor scales clips to the frame anyway
  const scale = opts.mode === 'final' ? 1 : 0.5;
  const w = Math.max(2, Math.round((opts.width * scale) / 2) * 2);
  const h = Math.max(2, Math.round((opts.height * scale) / 2) * 2);
  const format = opts.transparent ? 'webm' : 'mp4';
  const work = path.join(path.dirname(absOut), `.manim_${Date.now()}_${process.pid}`);
  fs.mkdirSync(work, { recursive: true });

  try {
    const args = [
      '-m', 'manim', 'render', absScript,
      ...(opts.scene ? [opts.scene] : []),
      '--resolution', `${w},${h}`,
      '--fps', String(opts.fps),
      '--format', format,
      '--media_dir', work,
      '--output_file', 'clip',
      '--disable_caching',
      '--progress_bar', 'none',
      ...(opts.transparent ? ['--transparent'] : []),
    ];
    try {
      await execFileAsync(python, args, {
        cwd: path.dirname(absScript),
        env: buildAugmentedEnv(),
        maxBuffer: 32 * 1024 * 1024,
        timeout: 1_800_000,
      });
    } catch (err: any) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).slice(-3000);
      throw new Error(`manim render failed for ${path.basename(absScript)}:\n${detail}`);
    }

    const rendered = findFile(path.join(work, 'videos'), `.${format}`);
    if (!rendered) throw new Error(`manim produced no .${format} file for ${absScript}`);

    let sourceDurationSec = 0;
    try {
      const { stderr } = await execFileAsync(ffmpeg, ['-hide_banner', '-i', rendered], { env: buildAugmentedEnv() }).catch((e: any) => e);
      const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(String(stderr));
      if (m) sourceDurationSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    } catch {
      // unknown length: the pad below still yields durationSec
    }

    const dur = opts.durationSec.toFixed(4);
    const input = opts.transparent ? ['-c:v', 'libvpx-vp9', '-i', rendered] : ['-i', rendered];
    const encode = opts.transparent
      ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', opts.mode === 'final' ? '18' : '32', '-row-mt', '1', '-auto-alt-ref', '0']
      : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', opts.mode === 'final' ? '16' : '23', '-preset', 'medium'];
    await execFileAsync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', ...input,
        '-vf', `fps=${opts.fps},tpad=stop_mode=clone:stop_duration=${dur}`,
        '-t', dur, '-an', ...encode, absOut],
      { env: buildAugmentedEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 900_000 },
    );
    return { outPath: absOut, sourceDurationSec };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}
