import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function findRepoRoot(startDir: string = __dirname): string {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    const pkgPath = path.join(current, 'package.json');
    const wsPath = path.join(current, 'packages');
    if (fs.existsSync(pkgPath) && fs.existsSync(wsPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg.name === 'local-montage') {
          return current;
        }
      } catch {
        // ignore parse errors
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

export const REPO_ROOT = findRepoRoot();

dotenv.config({ path: path.join(REPO_ROOT, '.env') });

function whichBinary(name: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0 && fs.existsSync(s));
    return first ?? null;
  } catch {
    return null;
  }
}

function parseVersionNumbers(name: string): number[] {
  const m = name.match(/(\d+(?:\.\d+)*)/);
  if (!m) return [0];
  return m[1].split('.').map((n) => Number.parseInt(n, 10) || 0);
}

function compareVersionDesc(a: string, b: string): number {
  const va = parseVersionNumbers(a);
  const vb = parseVersionNumbers(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function resolveBlenderBin(): string | null {
  const envBin = process.env.BLENDER_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }

  const onPath = whichBinary('blender');
  if (onPath) return onPath;

  if (process.platform === 'win32') {
    const baseDir = 'C:\\Program Files\\Blender Foundation';
    if (fs.existsSync(baseDir)) {
      const dirs = fs
        .readdirSync(baseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort(compareVersionDesc);
      for (const dirName of dirs) {
        const candidate = path.join(baseDir, dirName, 'blender.exe');
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } else if (process.platform === 'darwin') {
    const macCandidate = '/Applications/Blender.app/Contents/MacOS/Blender';
    if (fs.existsSync(macCandidate)) return macCandidate;
  }

  return null;
}

function findInToolsFfmpeg(exeName: string): string | null {
  const toolsFfmpeg = path.join(REPO_ROOT, '.tools', 'ffmpeg');
  const direct = path.join(toolsFfmpeg, 'bin', exeName);
  if (fs.existsSync(direct)) return direct;
  if (fs.existsSync(toolsFfmpeg)) {
    const entries = fs.readdirSync(toolsFfmpeg, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const nested = path.join(toolsFfmpeg, entry.name, 'bin', exeName);
        if (fs.existsSync(nested)) return nested;
      }
    }
  }
  return null;
}

export function resolveFfmpegBin(): string | null {
  const envBin = process.env.FFMPEG_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const localTools = findInToolsFfmpeg(exe);
  if (localTools) return localTools;

  const onPath = whichBinary('ffmpeg');
  if (onPath) return onPath;

  if (process.platform === 'win32') {
    const userHome = process.env.USERPROFILE || '';
    const condaCandidate = path.join(userHome, '.conda', 'envs', 'manim', 'Library', 'bin', 'ffmpeg.exe');
    if (fs.existsSync(condaCandidate)) return condaCandidate;
  }

  return null;
}

/**
 * Python interpreter that has Manim installed: MANIM_PYTHON, else the repo's own
 * .tools/manim-venv (created by `npm run doctor -- --fix`). Null if neither exists.
 */
export function resolveManimPython(): string | null {
  const envBin = process.env.MANIM_PYTHON?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const venv = path.join(REPO_ROOT, '.tools', 'manim-venv');
  const candidate =
    process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
  return fs.existsSync(candidate) ? candidate : null;
}

export function resolveFfprobeBin(): string | null {
  const envBin = process.env.FFPROBE_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const exe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const localTools = findInToolsFfmpeg(exe);
  if (localTools) return localTools;

  const ffmpeg = resolveFfmpegBin();
  if (ffmpeg) {
    const sibling = path.join(path.dirname(ffmpeg), exe);
    if (fs.existsSync(sibling)) return sibling;
  }

  return whichBinary('ffprobe');
}

export function buildAugmentedEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  const pathAdditions: string[] = [];

  const ffmpeg = resolveFfmpegBin();
  if (ffmpeg) pathAdditions.push(path.dirname(ffmpeg));

  const blender = resolveBlenderBin();
  if (blender) pathAdditions.push(path.dirname(blender));

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const currentPath = env[pathKey] || '';
  if (pathAdditions.length > 0) {
    env[pathKey] = [...pathAdditions, currentPath].filter(Boolean).join(path.delimiter);
  }

  if (ffmpeg && !env.FFMPEG_BIN) env.FFMPEG_BIN = ffmpeg;
  if (ffmpeg && !env.HYPERFRAMES_FFMPEG_PATH) env.HYPERFRAMES_FFMPEG_PATH = ffmpeg;
  const ffprobe = resolveFfprobeBin();
  if (ffprobe && !env.FFPROBE_BIN) env.FFPROBE_BIN = ffprobe;
  if (ffprobe && !env.HYPERFRAMES_FFPROBE_PATH) env.HYPERFRAMES_FFPROBE_PATH = ffprobe;
  if (blender && !env.BLENDER_BIN) env.BLENDER_BIN = blender;

  return env;
}

export function getProjectsRoot(): string {
  const root = process.env.PROJECTS_ROOT?.trim()
    ? path.resolve(process.env.PROJECTS_ROOT)
    : path.join(REPO_ROOT, 'projects');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getProjectDir(slug: string): string {
  return path.join(getProjectsRoot(), slug);
}

export function getTemplatesRoot(): string {
  const root = process.env.TEMPLATES_ROOT?.trim()
    ? path.resolve(process.env.TEMPLATES_ROOT)
    : path.join(REPO_ROOT, 'templates');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getTemplateDir(slug: string): string {
  return path.join(getTemplatesRoot(), slug);
}

export function getBlenderWorkerUrl(): string {
  const port = process.env.BLENDER_WORKER_PORT?.trim() || '4322';
  return `http://127.0.0.1:${port}`;
}

export function getStudioUrl(): string {
  const port = process.env.STUDIO_PORT?.trim() || '4320';
  return `http://127.0.0.1:${port}`;
}
