import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT,resolveManimPython,resolveBlenderBin,resolveFfmpegBin } from '@local-montage/shared';
import type { BlenderClient } from './blender-client.js';
import { probeMedia } from './ffmpeg.js';

export const CACHE_SCHEMA_VERSION = 2;

export interface ShotCacheKeyInput {
  events?:unknown;
  shotId: string;
  projectDir: string;
  sourcePath: string;
  width: number;
  height: number;
  fps: number;
  mode: 'animatic' | 'draft' | 'final';
  engine?: string;
  samples?: number;
  inSec?: number;
  outSec?: number;
  durationSec: number;
  transparent?: boolean;
  explicitDeps?: string[];
  textureDeps?: string[];
  textures?: readonly { id: string; outputPath: string }[];
  blenderClient?: BlenderClient;
  /** Trace imports with the local scanner only (no Blender worker, no helper files): used for Manim scenes */
  plainSource?: boolean;
}

function hashFileInto(hasher: crypto.Hash, absPath: string, label: string): void {
  if (!fs.existsSync(absPath)) {
    hasher.update(`MISSING:${label}\n`);
    return;
  }
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    const entries = fs
      .readdirSync(absPath, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.hyperframes') && e.name !== 'node_modules' && e.name !== '__pycache__')
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      hashFileInto(hasher, path.join(absPath, entry.name), `${label}/${entry.name}`);
    }
    return;
  }
  hasher.update(`FILE:${label}:${stat.size}\n`);
  const fd=fs.openSync(absPath,'r');
  try{
    const buf=Buffer.allocUnsafe(Math.min(stat.size||1,1024*1024));
    let count;
    while((count=fs.readSync(fd,buf))>0)hasher.update(buf.subarray(0,count));
  }finally{fs.closeSync(fd);}
  hasher.update('\n');
}

function getWorkerHelperFiles(selected?:string[]|null): string[] {
  const workerRoot = path.join(REPO_ROOT, 'packages', 'blender-worker');
  const out: string[] = [];
  for (const rel of ['gpu_setup.py', 'worker.py', 'introspect.py', 'checkpoints.py', 'helpers']) {
    const full = path.join(workerRoot, rel);
    if (!fs.existsSync(full)) continue;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(full)) {
        if (f.endsWith('.py')&&(f==='picking.py'||!selected||selected.includes(f))) out.push(path.join(full, f));
      }
    } else {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Fallback regex Python dependency scanner for local `assets` modules.
 */
export function collectPythonAssetDependencies(
  entryPyPath: string,
  projectDir: string,
  visited: Set<string> = new Set(),
): string[] {
  const absEntry = path.resolve(entryPyPath);
  if (visited.has(absEntry) || !fs.existsSync(absEntry) || fs.statSync(absEntry).isDirectory()) {
    return [];
  }
  visited.add(absEntry);

  const code = fs.readFileSync(absEntry, 'utf8');
  const discovered: string[] = [];

  const importRe = /^[ \t]*import[ \t]+([a-zA-Z0-9_., \t]+)/gm;
  const fromRe = /^[ \t]*from[ \t]+([a-zA-Z0-9_.]+)[ \t]+import[ \t]+(?:\(([^)]+)\)|([a-zA-Z0-9_., \t*]+))/gm;

  const candidateModulePaths: string[] = [];

  let m: RegExpExecArray | null;
  while ((m = importRe.exec(code)) !== null) {
    const parts = m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim());
    for (const mod of parts) {
      if (mod === 'assets' || mod.startsWith('assets.')) {
        candidateModulePaths.push(mod);
      }
    }
  }

  while ((m = fromRe.exec(code)) !== null) {
    const base = m[1].trim();
    const rawNames = m[2] ?? m[3] ?? '';
    const names = rawNames.split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim());
    if (base === 'assets') {
      for (const n of names) {
        if (n && n !== '*') candidateModulePaths.push(`assets.${n}`);
      }
    } else if (base.startsWith('assets.')) {
      candidateModulePaths.push(base);
      for (const n of names) {
        if (n && n !== '*') candidateModulePaths.push(`${base}.${n}`);
      }
    }
  }

  for (const mod of candidateModulePaths) {
    const relSegments = mod.split('.');
    const asPy = path.join(projectDir, ...relSegments) + '.py';
    const asInit = path.join(projectDir, ...relSegments, '__init__.py');
    for (const candidate of [asPy, asInit]) {
      if (fs.existsSync(candidate) && !visited.has(path.resolve(candidate))) {
        const resolved = path.resolve(candidate);
        discovered.push(resolved);
        discovered.push(...collectPythonAssetDependencies(resolved, projectDir, visited));
      }
    }
  }

  return Array.from(new Set(discovered)).sort();
}

export function collectLiteralTextureRefs(entryPyPath: string, projectDir: string): string[] {
  if (!fs.existsSync(entryPyPath) || fs.statSync(entryPyPath).isDirectory()) return [];
  const code = fs.readFileSync(entryPyPath, 'utf8');
  const refs = new Set<string>();
  const re = /["']([^"']*assets[\\/]+textures[\\/]+[^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const candidate = path.resolve(projectDir, m[1]);
    if (fs.existsSync(candidate)) refs.add(candidate);
  }
  return Array.from(refs).sort();
}

export async function resolvePythonDepsWithAst(
  entryPyPath: string,
  projectDir: string,
  blenderClient?: BlenderClient,
): Promise<string[]> {
  if (blenderClient) {
    try {
      const files = await blenderClient.astDeps(entryPyPath, projectDir);
      if (Array.isArray(files)) return files;
    } catch {
      // fall back to local regex scanner if worker unavailable
    }
  }
  return collectPythonAssetDependencies(entryPyPath, projectDir);
}

export async function computeShotCacheKey(
  input: ShotCacheKeyInput,
): Promise<{ hash: string; dependencyFiles: string[] }> {
  const hasher = crypto.createHash('sha256');
  const absSource = path.isAbsolute(input.sourcePath)
    ? input.sourcePath
    : path.resolve(input.projectDir, input.sourcePath);

  const identity=(file:string|null)=>{
    if(!file||!fs.existsSync(file))return null;
    const info=fs.statSync(file);
    return [path.basename(file),info.size,info.mtimeMs];
  };
  const hf=path.join(REPO_ROOT,'node_modules/hyperframes/package.json');
  const renderer=input.blenderClient?identity(resolveBlenderBin()):input.plainSource?identity(resolveManimPython()):
    fs.existsSync(hf)?JSON.parse(fs.readFileSync(hf,'utf8')).version:null;
  const meta = {
    renderer,ffmpeg:identity(resolveFfmpegBin()),
    events:input.events,
    cacheSchema: CACHE_SCHEMA_VERSION,
    shotId: input.shotId,
    width: input.width,
    height: input.height,
    fps: input.fps,
    mode: input.mode,
    engine: input.engine || '',
    samples: input.samples ?? null,
    inSec: input.inSec ?? null,
    outSec: input.outSec ?? null,
    durationSec: input.durationSec,
    transparent: Boolean(input.transparent),
  };
  hasher.update(JSON.stringify(meta) + '\n');

  const deps: string[] = [absSource];
  const board = path.join(input.projectDir, 'story.json');
  if (input.blenderClient && fs.existsSync(board)) {
    const shot = JSON.parse(fs.readFileSync(board,'utf8')).shots.find((s: {id:string})=>s.id===input.shotId);
    if (shot) hasher.update(JSON.stringify([shot.entities,shot.camera,shot.beats]));
  }
  if (input.plainSource && absSource.endsWith('.py') && fs.existsSync(absSource)) {
    // Manim scene: track the project's own assets/*.py imports and literal file references,
    // but not the Blender worker helpers (a Manim scene never imports them)
    const pyDeps = collectPythonAssetDependencies(absSource, input.projectDir);
    deps.push(...pyDeps);
    for (const f of [absSource, ...pyDeps]) deps.push(...collectLiteralTextureRefs(f, input.projectDir));
  } else if (absSource.endsWith('.py') && fs.existsSync(absSource)) {
    const graph=await input.blenderClient?.dependencyGraph?.(absSource,input.projectDir).catch(()=>undefined);
    const pyDeps = graph?.files??await resolvePythonDepsWithAst(absSource, input.projectDir, input.blenderClient);
    deps.push(...pyDeps);
    deps.push(...collectLiteralTextureRefs(absSource, input.projectDir));
    for (const pyFile of pyDeps) {
      deps.push(...collectLiteralTextureRefs(pyFile, input.projectDir));
    }
    for (const helperFile of getWorkerHelperFiles(graph?.helpers)) {
      hashFileInto(hasher, helperFile, 'worker/' + path.basename(helperFile));
    }
  }

  for (const d of input.explicitDeps || []) {
    deps.push(path.isAbsolute(d) ? d : path.resolve(input.projectDir, d));
  }
  for (const t of input.textureDeps || []) {
    const texture = input.textures?.find(tex => tex.id === t);
    if (texture) {
      deps.push(path.resolve(input.projectDir, texture.outputPath));
      continue;
    }
    const direct = path.isAbsolute(t) ? t : path.resolve(input.projectDir, t);
    const inTextures = path.resolve(input.projectDir, 'assets', 'textures', t);
    deps.push(fs.existsSync(direct) ? direct : inTextures);
  }

  const uniqueDeps = Array.from(new Set(deps.map((p) => path.resolve(p)))).sort();
  for (const depPath of uniqueDeps) {
    const rel = path.relative(input.projectDir, depPath) || path.basename(depPath);
    hashFileInto(hasher, depPath, rel.replace(/\\/g, '/'));
  }

  return {
    hash: hasher.digest('hex').slice(0, 24),
    dependencyFiles: uniqueDeps,
  };
}

export function getCacheDir(projectDir: string): string {
  const dir = path.join(projectDir, '.montage', 'cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function findCachedShot(
  cacheDirRoot: string,
  hash: string,
  exts = ['.mp4', '.webm', '.mov'],
): string | null {
  const cacheDir = getCacheDir(cacheDirRoot);
  const metaPath = path.join(cacheDir, `${hash}.json`);
  if (!fs.existsSync(metaPath)) {
    return null;
  }
  let expectedSize: number | null = null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (typeof meta.sizeBytes === 'number') expectedSize = meta.sizeBytes;
  } catch {
    return null; // unreadable sidecar: treat as a miss and re-render
  }
  for (const ext of exts) {
    const candidate = path.join(cacheDir, `${hash}${ext}`);
    if (!fs.existsSync(candidate)) continue;
    const size = fs.statSync(candidate).size;
    // A file whose size differs from what was recorded at commit time was truncated or overwritten
    if (size > 0 && (expectedSize === null || size === expectedSize)) {
      return candidate;
    }
  }
  return null;
}

export async function commitTempToCache(
  tempPath: string,
  finalPath: string,
  cacheDirRoot: string,
  hash: string,
  meta: Record<string, any>,
): Promise<string> {
  await probeMedia(tempPath);
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.renameSync(tempPath, finalPath);
  const metaPath = path.join(getCacheDir(cacheDirRoot), `${hash}.json`);
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ ...meta, sizeBytes: fs.statSync(finalPath).size }, null, 2),
    'utf8',
  );
  return finalPath;
}
