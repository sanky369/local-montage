import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT, buildAugmentedEnv } from '@local-montage/shared';

const execFileAsync = promisify(execFile);

function getHyperframesScript(): string {
  const candidate = path.join(REPO_ROOT, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs');
  if (fs.existsSync(candidate)) return candidate;
  throw new Error(`hyperframes CLI entrypoint not found at ${candidate}`);
}

/**
 * HyperFrames serves only the composition folder, so a path that leaves it renders as a missing file
 * without any error. Name it instead.
 */
function assertSelfContained(dir: string) {
  if (!fs.statSync(dir).isDirectory()) return;
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(html?|css)$/i.test(name) || /(^|[\\/])(node_modules|\.hyperframes)[\\/]/.test(name)) continue;
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, '');
    for (const [, ref] of text.matchAll(/["'`(=]\s*(\.\.\/[^"'`()\s<>]+)/g)) {
      const target = path.relative(dir, path.resolve(path.dirname(file), ref));
      if (target.startsWith('..') || path.isAbsolute(target))
        throw new Error(
          `${name} uses ${ref}, which is outside its composition folder and cannot be loaded. ` +
            'Copy the file into the folder and change the path.',
        );
    }
  }
}

async function execHyperframes(
  args: string[],
  cwd: string,
  timeoutMs = 600_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const script = getHyperframesScript();
  const env = buildAugmentedEnv({ HYPERFRAMES_SKIP_SKILLS: '1' });
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
      cwd,
      env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || ''),
      exitCode: typeof err?.code === 'number' ? err.code : 1,
    };
  }
}

function extractLastJson(text: string): any {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim().startsWith('{')) {
        const candidate = lines.slice(i).join('\n');
        try {
          return JSON.parse(candidate);
        } catch {
          // continue searching upwards
        }
      }
    }
  }
  return null;
}

export async function hfInit(
  targetDir: string,
  opts: { resolution?: '1080p' | 'portrait' | '4k' | 'square' | 'landscape'; example?: string } = {},
): Promise<{ ok: boolean; dir: string; stdout: string }> {
  const absDir = path.resolve(targetDir);
  fs.mkdirSync(path.dirname(absDir), { recursive: true });
  const args = ['init', absDir, '--non-interactive', '--skip-skills'];
  if (opts.resolution) args.push('--resolution', opts.resolution);
  if (opts.example) args.push('--example', opts.example);

  const res = await execHyperframes(args, path.dirname(absDir));
  if (res.exitCode !== 0) {
    throw new Error(`hyperframes init failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return { ok: true, dir: absDir, stdout: res.stdout };
}

export async function hfLint(dirOrFile: string): Promise<{ ok: boolean; report: any; raw: string }> {
  const abs = path.resolve(dirOrFile);
  const cwd = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
  const res = await execHyperframes(['lint', abs, '--json'], cwd);
  const report = extractLastJson(res.stdout) || extractLastJson(res.stderr) || { raw: res.stdout };
  return { ok: res.exitCode === 0, report, raw: res.stdout };
}

export async function hfCheck(
  dir: string,
  opts: { strict?: boolean; snapshots?: boolean } = {},
): Promise<{ ok: boolean; report: any; raw: string }> {
  const abs = path.resolve(dir);
  assertSelfContained(abs);
  const args = ['check', abs, '--json', '--no-craft'];
  if (opts.strict) args.push('--strict');
  if (opts.snapshots) args.push('--snapshots');
  const res = await execHyperframes(args, abs);
  const report = extractLastJson(res.stdout) || extractLastJson(res.stderr) || { raw: res.stdout, stderr: res.stderr };
  return { ok: res.exitCode === 0, report, raw: res.stdout };
}

export async function hfSnapshot(
  dir: string,
  timestampsSec: number[],
  outDir: string,
): Promise<{ paths: string[]; stdout: string }> {
  const abs = path.resolve(dir);
  assertSelfContained(abs);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });

  const atArg = timestampsSec.map((t) => Number(t.toFixed(3))).join(',');
  const res = await execHyperframes(
    ['snapshot', abs, '--at', atArg, '--no-end', '-o', absOut],
    abs,
  );
  if (res.exitCode !== 0) {
    throw new Error(`hyperframes snapshot failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }

  const pngs = fs
    .readdirSync(absOut)
    .filter((f) => f.toLowerCase().endsWith('.png'))
    .sort()
    .map((f) => path.join(absOut, f));

  return { paths: pngs, stdout: res.stdout };
}

export async function hfRender(
  dir: string,
  opts: {
    outPath: string;
    quality?: 'draft' | 'looks' | 'delivery';
    format?: 'mp4' | 'webm' | 'mov' | 'png-sequence';
    transparent?: boolean;
    fps?: number;
    resolution?: string;
    startSec?: number;
    endSec?: number;
  },
): Promise<{ outPath: string; format: string; stdout: string }> {
  const abs = path.resolve(dir);
  assertSelfContained(abs);
  const absOut = path.resolve(opts.outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  const format = opts.format || (opts.transparent ? 'webm' : 'mp4');
  const quality = opts.quality || 'draft';

  const args = [
    'render',
    abs,
    '--format',
    format,
    '--quality',
    quality,
    '--workers',
    '2',
    '--quiet',
    '-o',
    absOut,
  ];
  if (opts.fps) args.push('--fps', String(opts.fps));
  if (opts.resolution) args.push('--resolution', opts.resolution);
  if (opts.startSec !== undefined) args.push('--start', String(opts.startSec));
  if (opts.endSec !== undefined) args.push('--end', String(opts.endSec));

  const res = await execHyperframes(args, abs, 600_000);
  if (res.exitCode !== 0) {
    throw new Error(`hyperframes render failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }

  return { outPath: absOut, format, stdout: res.stdout };
}

export async function hfRenderTexture(
  dir: string,
  opts: {
    outPath: string;
    format: 'png' | 'mp4' | 'png_sequence';
    atSec?: number;
    quality?: 'draft' | 'looks' | 'delivery';
    fps?: number;
  },
): Promise<{ outPath: string }> {
  const abs = path.resolve(dir);
  const absOut = path.resolve(opts.outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  if (opts.format === 'png') {
    const tmpSnap = path.join(path.dirname(absOut), `.snap_tex_${Date.now()}`);
    try {
      const snap = await hfSnapshot(abs, [opts.atSec ?? 0.5], tmpSnap);
      const firstPng = snap.paths[0];
      if (!firstPng || !fs.existsSync(firstPng)) {
        throw new Error(`hyperframes snapshot produced no PNG for texture in ${abs}`);
      }
      fs.copyFileSync(firstPng, absOut);
      return { outPath: absOut };
    } finally {
      fs.rmSync(tmpSnap, { recursive: true, force: true });
    }
  }

  if (opts.format === 'png_sequence') {
    await hfRender(abs, {
      outPath: absOut,
      format: 'png-sequence',
      quality: opts.quality || 'looks',
      fps: opts.fps,
    });
    return { outPath: absOut };
  }

  await hfRender(abs, {
    outPath: absOut,
    format: 'mp4',
    quality: opts.quality || 'looks',
    fps: opts.fps,
  });
  return { outPath: absOut };
}

/** Restrict inspection to commands that return diagnostics, without installing catalog assets. */
export async function hfInspect(target:string,kind:'validate'|'audio'|'probe'|'cuts'){
  const file=path.resolve(target);
  const dir=fs.statSync(file).isDirectory();
  if(dir!==(kind==='validate'))throw Error('Validate needs a composition directory. Other measurements need a media file.');
  const args=kind==='validate'||kind==='audio'?[kind,file,'--json']:['measure',kind,file,'--json'];
  const res=await execHyperframes(args,dir?file:path.dirname(file));
  const report=extractLastJson(res.stdout)??extractLastJson(res.stderr);
  if(!report)throw Error('No JSON from HyperFrames: '+(res.stderr||res.stdout).slice(-2000));
  return {passed:res.exitCode===0,report};
}

export async function withComposition<T>(
  projectDir:string,absSrc:string,opts:{events?:unknown[];anchors?:unknown;masks?:unknown;fps:number;width:number;height:number},
  use:(composition:string)=>Promise<T>
):Promise<T>{
  const {fps,width,height}=opts;
  if(!opts.events?.length&&!opts.anchors)return use(absSrc);
  const staged=path.join(projectDir,'.montage/tmp','html-'+crypto.randomUUID());
  if(!fs.statSync(absSrc).isDirectory()||staged.startsWith(absSrc+path.sep))throw Error('Use a dedicated HyperFrames composition directory');
  try {
    fs.cpSync(absSrc,staged,{recursive:true,filter:p=>path.basename(p)!=='.hyperframes'});
        const index=path.join(staged,'index.html');
        const payload=JSON.stringify({events:opts.events??[],anchors:opts.anchors,masks:opts.masks,fps,width,height}).replaceAll('<','\\u003c');
        const tag='<script>window.MONTAGE='+payload+';</script>';
        const html=fs.readFileSync(index,'utf8');
        fs.writeFileSync(index,/<head\b[^>]*>/i.test(html)?html.replace(/<head\b[^>]*>/i,m=>m+tag):tag+html);

    return await use(staged);
  }finally{
    try{fs.rmSync(staged,{recursive:true,force:true,maxRetries:4,retryDelay:150});}
    catch(err:any){if(!['EBUSY','EPERM'].includes(err.code))throw err;}
  }
}
