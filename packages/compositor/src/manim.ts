import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildAugmentedEnv, resolveFfmpegBin, resolveManimPython } from '@local-montage/shared';

const execFileAsync = promisify(execFile);

/** Run a command with stdin closed (Manim would otherwise wait forever on an interactive prompt). */
function runNoStdin(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-200_000)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-200_000)));
    const timer = setTimeout(() => child.kill(), opts.timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Classes in the file that look like Manim scenes (they subclass something ending in "Scene"). */
export function listManimScenes(scriptPath: string): string[] {
  const code = fs.readFileSync(scriptPath, 'utf8');
  const re = /^class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:/gm;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (/Scene\b/.test(m[2])) out.push(m[1]);
  }
  return out;
}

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
    events?:unknown;
    scene?: string;
    /** Project root: the working directory, and on PYTHONPATH so scenes can `from assets import ...` */
    projectDir?: string;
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
  const projectDir = opts.projectDir ? path.resolve(opts.projectDir) : path.dirname(absScript);

  // Decide the scene up front: Manim asks interactively when a file has several and none is named
  const scenes = listManimScenes(absScript);
  let scene = opts.scene;
  if (scene && scenes.length && !scenes.includes(scene)) {
    throw new Error(`Manim scene "${scene}" not found in ${path.basename(absScript)}; it defines: ${scenes.join(', ')}`);
  }
  if (!scene) {
    if (scenes.length > 1) {
      throw new Error(
        `${path.basename(absScript)} defines several scenes (${scenes.join(', ')}); set "scene" on the clip in timeline.json`,
      );
    }
    scene = scenes[0];
  }

  // Draft/animatic cuts render at half size; the compositor scales clips to the frame anyway
  const scale = opts.mode === 'final' ? 1 : Math.min(0.5,640/Math.max(opts.width,opts.height));
  const w = Math.max(2, Math.round((opts.width * scale) / 2) * 2);
  const h = Math.max(2, Math.round((opts.height * scale) / 2) * 2);
  const format = opts.transparent ? 'webm' : 'mp4';
  const work = path.join(path.dirname(absOut), `.manim_${Date.now()}_${process.pid}`);
  fs.mkdirSync(work, { recursive: true });

  try {
    const args = [
      '-m', 'manim', 'render', absScript,
      ...(scene ? [scene] : []),
      '--resolution', `${w},${h}`,
      '--fps', String(opts.fps),
      '--format', format,
      '--media_dir', work,
      '--output_file', 'clip',
      '--disable_caching',
      '--progress_bar', 'none',
      ...(opts.transparent ? ['--transparent'] : []),
    ];
    const env = buildAugmentedEnv();
    env.MONTAGE_EVENTS=JSON.stringify(opts.events??[]);
    env.PYTHONPATH = [projectDir, env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    const run = await runNoStdin(python, args, { cwd: projectDir, env, timeoutMs: 1_800_000 });
    if (run.code !== 0) {
      const detail = (run.stderr || run.stdout || `exit code ${run.code}`).slice(-3000);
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
