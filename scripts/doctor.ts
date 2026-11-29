/**
 * Environment doctor.
 *
 *   npm run doctor            report what is installed
 *   npm run doctor -- --fix   also install the missing pieces that can be installed automatically
 *                             (KaTeX, Parakeet, Manim, and the Blender extras: Camera Shakify,
 *                             Molecular Nodes, MPFB + its asset pack, BlenderGIS), then check again
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import {
  REPO_ROOT,
  buildAugmentedEnv,
  resolveBlenderBin,
  resolveFfmpegBin,
  resolveFfprobeBin,
  resolveManimPython,
} from '../packages/shared/src/env.js';

interface Fix {
  /** What gets installed, shown before running it */
  label: string;
  cmd: string;
  args: string[];
  shell?: boolean;
  timeoutMs?: number;
}

interface CheckResult {
  name: string;
  required: boolean;
  ok: boolean;
  detail: string;
  /** How to install it when missing (one command, or several run in order); used by --fix */
  fix?: Fix | Fix[];
}

const steps = (f: Fix | Fix[]): Fix[] => (Array.isArray(f) ? f : [f]);

const env = buildAugmentedEnv();
const isWin = process.platform === 'win32';
const npxCmd = isWin ? 'npx.cmd' : 'npx';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const SHAKIFY = 'bl_ext.blender_org.camera_shakify';
const WORKER_SETUP = path.join(REPO_ROOT, 'packages', 'blender-worker', 'setup');
const MANIM_VENV = path.join(REPO_ROOT, '.tools', 'manim-venv');

/** A Python 3.10-3.13 to build the Manim environment from (Manim's supported range). */
function findBasePython(): { cmd: string; pre: string[] } | null {
  const candidates: { cmd: string; pre: string[] }[] = isWin
    ? [{ cmd: 'py', pre: ['-3.12'] }, { cmd: 'py', pre: ['-3.13'] }, { cmd: 'py', pre: ['-3.11'] }, { cmd: 'py', pre: ['-3.10'] }, { cmd: 'python', pre: [] }]
    : [{ cmd: 'python3.12', pre: [] }, { cmd: 'python3.11', pre: [] }, { cmd: 'python3', pre: [] }];
  for (const c of candidates) {
    const r = runCmd(c.cmd, [...c.pre, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])']);
    const [maj, min] = r.stdout.split('.').map(Number);
    if (r.ok && maj === 3 && min >= 10 && min <= 13) return c;
  }
  return null;
}

function runCmd(cmd: string, args: string[], useShell = false, timeout = 30000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: useShell,
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || '').trim(),
    };
  }
}

function fixHint(fix: Fix | Fix[]): string {
  const q = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  return steps(fix)
    .map((f) => {
      const cmd = q(f.cmd.replace(/\.cmd$/, ''));
      // PowerShell needs the call operator to run a quoted path
      return `${cmd.startsWith('"') ? '& ' : ''}${cmd} ${f.args.map(q).join(' ')}`;
    })
    .join('; ');
}

function runChecks(): CheckResult[] {
  const results: CheckResult[] = [];

  // 1. Node.js >= 22
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  results.push({
    name: 'Node.js',
    required: true,
    ok: nodeMajor >= 22,
    detail: `v${process.versions.node} (need >= 22)`,
  });

  // 2. Git
  const gitRes = runCmd('git', ['--version']);
  results.push({
    name: 'Git',
    required: true,
    ok: gitRes.ok,
    detail: gitRes.ok ? gitRes.stdout : gitRes.stderr,
  });

  // 3. Blender + GPU backend + Python (+ Camera Shakify extension)
  const blenderBin = resolveBlenderBin();
  if (!blenderBin) {
    results.push({
      name: 'Blender',
      required: true,
      ok: false,
      detail: 'Not found. Set BLENDER_BIN or install Blender 4.2+/5.3',
    });
  } else {
    const probeScript = `
import bpy, sys, json, addon_utils
v = bpy.app.version_string
py = sys.version.split()[0]
engines = [e.identifier for e in bpy.context.scene.render.bl_rna.properties['engine'].enum_items]
prefs = bpy.context.preferences.addons['cycles'].preferences
gpu_backend = 'CPU'
gpu_devices = []
for b in ['OPTIX', 'CUDA', 'METAL', 'HIP', 'ONEAPI']:
    try:
        prefs.compute_device_type = b
        prefs.get_devices()
        matched = [d.name for d in prefs.devices if d.type == b]
        if matched:
            gpu_backend = b
            gpu_devices = matched
            break
    except Exception:
        pass
mods = {m.__name__ for m in addon_utils.modules()}
shakify = '${SHAKIFY}' in mods
molnodes = 'bl_ext.blender_org.molecularnodes' in mods
blendergis = 'BlenderGIS' in mods
mpfb = 'bl_ext.blender_org.mpfb' in mods
mpfb_skins = 0
if mpfb:
    try:
        addon_utils.enable('bl_ext.blender_org.mpfb', default_set=True)
        from bl_ext.blender_org.mpfb.services.assetservice import AssetService
        mpfb_skins = len(AssetService.list_mhmat_assets('skins'))
    except Exception:
        pass
print('DOCTOR_BLENDER:' + json.dumps({'version': v, 'python': py, 'engines': engines, 'gpu_backend': gpu_backend, 'gpu_devices': gpu_devices, 'shakify': shakify, 'molnodes': molnodes, 'blendergis': blendergis, 'mpfb': mpfb, 'mpfb_skins': mpfb_skins}))
`;
    const bRes = runCmd(blenderBin, ['--background', '--factory-startup', '--python-expr', probeScript], false, 120000);
    const line = bRes.stdout.split(/\r?\n/).find((l) => l.startsWith('DOCTOR_BLENDER:'));
    if (line) {
      const info = JSON.parse(line.slice('DOCTOR_BLENDER:'.length));
      results.push({
        name: 'Blender',
        required: true,
        ok: true,
        detail: `${info.version} (${blenderBin}) | Py ${info.python} | Cycles ${info.gpu_backend}: ${info.gpu_devices.join(', ') || 'CPU'}`,
      });
      results.push({
        name: 'Camera Shakify (optional)',
        required: false,
        ok: Boolean(info.shakify),
        detail: info.shakify
          ? 'installed (helpers.camera_fx.add_shake)'
          : 'not installed: camera shake is skipped',
        fix: {
          label: 'Camera Shakify Blender extension from extensions.blender.org (~80 KB)',
          cmd: blenderBin,
          args: ['--command', 'extension', 'install', '--sync', '--enable', 'camera_shakify'],
          timeoutMs: 300_000,
        },
      });
      results.push({
        name: 'Molecular Nodes (optional)',
        required: false,
        ok: Boolean(info.molnodes),
        detail: info.molnodes ? 'installed (helpers.molecules)' : 'not installed: no protein / DNA / molecule shots',
        fix: {
          label: 'Molecular Nodes Blender extension from extensions.blender.org (~100 MB with its libraries)',
          cmd: blenderBin,
          args: ['--command', 'extension', 'install', '--sync', '--enable', 'molecularnodes'],
          timeoutMs: 900_000,
        },
      });
      const mpfbFix: Fix[] = [];
      if (!info.mpfb) {
        mpfbFix.push({
          label: 'MPFB (MakeHuman) Blender extension from extensions.blender.org',
          cmd: blenderBin,
          args: ['--command', 'extension', 'install', '--sync', '--enable', 'mpfb'],
          timeoutMs: 600_000,
        });
      }
      mpfbFix.push({
        label: 'MakeHuman system asset pack, CC0 skins/hair/clothes (~280 MB download)',
        cmd: blenderBin,
        args: ['--background', '--factory-startup', '--python', path.join(WORKER_SETUP, 'install_mpfb_assets.py')],
        timeoutMs: 1_800_000,
      });
      results.push({
        name: 'MPFB humans (optional)',
        required: false,
        ok: Boolean(info.mpfb) && info.mpfb_skins > 0,
        detail: !info.mpfb
          ? 'not installed: no realistic people (helpers.people)'
          : info.mpfb_skins > 0
            ? `installed with ${info.mpfb_skins} skins (helpers.people)`
            : 'installed, but the asset pack (skins, hair, clothes) is missing',
        fix: mpfbFix,
      });
      results.push({
        name: 'BlenderGIS (optional)',
        required: false,
        ok: Boolean(info.blendergis),
        detail: info.blendergis
          ? 'installed (GeoTIFF / shapefile / OSM file import)'
          : 'not installed: helpers.terrain still works; only GIS file import is missing',
        fix: {
          label: 'BlenderGIS add-on from github.com/domlysz/BlenderGIS',
          cmd: blenderBin,
          args: ['--background', '--factory-startup', '--python', path.join(WORKER_SETUP, 'install_blendergis.py')],
          timeoutMs: 300_000,
        },
      });
    } else {
      results.push({
        name: 'Blender',
        required: true,
        ok: false,
        detail: `Failed to probe ${blenderBin}: ${bRes.stderr || bRes.stdout}`,
      });
    }
  }

  // 4. FFmpeg & FFprobe & encoders
  const ffmpegBin = resolveFfmpegBin();
  const ffprobeBin = resolveFfprobeBin();
  if (!ffmpegBin || !ffprobeBin) {
    results.push({
      name: 'FFmpeg / FFprobe',
      required: true,
      ok: false,
      detail: `ffmpeg=${ffmpegBin ?? 'missing'}, ffprobe=${ffprobeBin ?? 'missing'}`,
    });
  } else {
    const ver = runCmd(ffmpegBin, ['-version']);
    const firstLine = ver.stdout.split(/\r?\n/)[0] || 'unknown';
    const encTest = (codec: string) =>
      runCmd(ffmpegBin, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=0.2:size=256x256:rate=24', '-pix_fmt', 'yuv420p', '-c:v', codec, '-f', 'null', '-']);
    const encList = [encTest('h264_nvenc').ok ? 'h264_nvenc' : null, encTest('libx264').ok ? 'libx264' : null].filter(Boolean);
    results.push({
      name: 'FFmpeg / FFprobe',
      required: true,
      ok: ver.ok && encList.length > 0,
      detail: `${firstLine} (${ffmpegBin}) | Encoders: ${encList.join(', ') || 'none'}`,
    });
  }

  // 5. HyperFrames CLI (+ Parakeet speech model)
  const hfRes = runCmd(npxCmd, ['--no-install', 'hyperframes', '--version'], isWin);
  results.push({
    name: 'HyperFrames CLI',
    required: true,
    ok: hfRes.ok,
    detail: hfRes.ok ? `v${hfRes.stdout}` : hfRes.stderr || 'Not installed',
  });

  // 6. Optional transcription: Whisper on PATH, or the Parakeet model for hyperframes transcribe
  const whisperRes = runCmd(isWin ? 'where' : 'which', ['faster-whisper']);
  const whisperStd = runCmd(isWin ? 'where' : 'which', ['whisper']);
  results.push({
    name: 'Local Whisper (optional)',
    required: false,
    ok: whisperRes.ok || whisperStd.ok,
    detail: whisperRes.ok ? 'faster-whisper found' : whisperStd.ok ? 'whisper found' : 'Not on PATH (will use hyperframes transcribe fallback)',
  });

  if (hfRes.ok) {
    const mRes = runCmd(npxCmd, ['--no-install', 'hyperframes', 'models', 'list', '--json'], isWin);
    let parakeet: any = null;
    try {
      const jsonLine = mRes.stdout.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}';
      parakeet = (JSON.parse(jsonLine).models || []).find((m: any) => m.engine === 'parakeet') ?? null;
    } catch {
      // unreadable output: reported as not installed
    }
    results.push({
      name: 'Parakeet speech model (opt.)',
      required: false,
      ok: Boolean(parakeet?.installed),
      detail: parakeet?.installed
        ? `${parakeet.model} installed (audio_transcribe word timings)`
        : 'not installed: audio_transcribe fails unless Whisper is on PATH',
      fix: {
        label: 'Parakeet speech model for audio_transcribe (a few hundred MB)',
        cmd: npxCmd,
        args: ['--no-install', 'hyperframes', 'models', 'install', 'parakeet'],
        shell: isWin,
        timeoutMs: 1_800_000,
      },
    });
  }

  // 7. KaTeX (npm dependency used by scripts/add-katex.ts)
  let katexVersion: string | null = null;
  try {
    katexVersion = createRequire(path.join(REPO_ROOT, 'package.json'))('katex/package.json').version;
  } catch {
    // not installed
  }
  results.push({
    name: 'KaTeX (optional)',
    required: false,
    ok: Boolean(katexVersion),
    detail: katexVersion ? `v${katexVersion} (scripts/add-katex.ts)` : 'not installed: overlays cannot typeset equations',
    fix: { label: 'npm dependencies, including KaTeX', cmd: npmCmd, args: ['install'], shell: isWin, timeoutMs: 600_000 },
  });

  // 8. Manim (math animation clips) in its own Python environment, plus LaTeX for MathTex
  const manimPy = resolveManimPython();
  const manimVer = manimPy ? runCmd(manimPy, ['-m', 'manim', '--version'], false, 120000) : null;
  let manimFix: Fix[] | undefined;
  const base = manimVer?.ok ? null : findBasePython();
  if (!manimVer?.ok && base) {
    const venvPy = isWin ? path.join(MANIM_VENV, 'Scripts', 'python.exe') : path.join(MANIM_VENV, 'bin', 'python');
    manimFix = [
      { label: 'Python environment for Manim (.tools/manim-venv)', cmd: base.cmd, args: [...base.pre, '-m', 'venv', MANIM_VENV] },
      { label: 'Manim Community Edition (pip)', cmd: venvPy, args: ['-m', 'pip', 'install', '--upgrade', 'pip', 'manim'], timeoutMs: 1_800_000 },
    ];
  }
  results.push({
    name: 'Manim (optional)',
    required: false,
    ok: Boolean(manimVer?.ok),
    detail: manimVer?.ok
      ? `${manimVer.stdout.split(/\r?\n/)[0]} (${manimPy})`
      : base
        ? 'not installed: "manim" clips in timeline.json will fail'
        : 'not installed, and no Python 3.10-3.13 found to install it with',
    fix: manimFix,
  });
  const latex = runCmd(isWin ? 'where' : 'which', ['latex']);
  results.push({
    name: 'LaTeX for Manim (optional)',
    required: false,
    ok: latex.ok,
    detail: latex.ok
      ? 'found (Manim MathTex / Tex available)'
      : `not found: use Manim Text/MarkupText, or KaTeX overlays for equations. To add it: ${isWin ? 'winget install MiKTeX.MiKTeX' : 'install TeX Live'}`,
  });

  // 9. Shared download cache (Poly Haven, terrain tiles, OpenStreetMap, PDB), outside project Git
  const dlCache = process.env.MONTAGE_DOWNLOAD_CACHE?.trim() || path.join(REPO_ROOT, '.cache', 'downloads');
  let dlBytes = 0;
  let dlFiles = 0;
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        dlFiles++;
        dlBytes += fs.statSync(p).size;
      }
    }
  };
  walk(dlCache);
  results.push({
    name: 'Download cache (info)',
    required: false,
    ok: true,
    detail: `${dlFiles} files, ${(dlBytes / 1048576).toFixed(0)} MB at ${dlCache} (safe to delete; refetched on demand)`,
  });

  const hasEleven = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
  const hasFal = Boolean(process.env.FAL_KEY?.trim());
  results.push({
    name: 'BYOK Audio Keys (optional)',
    required: false,
    ok: hasEleven || hasFal,
    detail: `ELEVENLABS_API_KEY=${hasEleven ? 'set' : 'unset'}, FAL_KEY=${hasFal ? 'set' : 'unset'}`,
  });

  return results;
}

function report(results: CheckResult[]): boolean {
  const envPath = path.join(REPO_ROOT, '.env');
  console.log('\nlocal-montage Environment Doctor\n================================');
  let failedRequired = false;
  for (const r of results) {
    const tag = r.ok ? '[PASS]' : r.required ? '[FAIL]' : '[INFO]';
    if (!r.ok && r.required) failedRequired = true;
    console.log(`${tag} ${r.name.padEnd(28)} ${r.detail}`);
    if (!r.ok && r.fix) console.log(`       ${''.padEnd(28)} install: ${fixHint(r.fix)}`);
  }
  console.log(`\nRepo root: ${REPO_ROOT}`);
  console.log(`.env file: ${fs.existsSync(envPath) ? 'present' : 'missing (copy .env.example to .env)'}\n`);
  return failedRequired;
}

let results = runChecks();
const missingFixable = results.filter((r) => !r.ok && r.fix);

if (process.argv.includes('--fix') && missingFixable.length) {
  console.log(`\nInstalling ${missingFixable.length} missing item(s)...`);
  for (const r of missingFixable) {
    for (const fix of steps(r.fix!)) {
      console.log(`\n> ${fix.label}\n  ${fixHint(fix)}`);
      try {
        execFileSync(fix.cmd, fix.args, {
          cwd: REPO_ROOT,
          env,
          shell: fix.shell ?? false,
          timeout: fix.timeoutMs ?? 300_000,
          stdio: 'inherit',
        });
      } catch (err: any) {
        console.log(`  failed: ${err?.message || err}`);
        break; // later steps depend on this one
      }
    }
  }
  console.log('\nChecking again...');
  results = runChecks();
} else if (missingFixable.length) {
  console.log(`\n${missingFixable.length} optional item(s) missing. Install them with: npm run doctor -- --fix`);
}

if (report(results)) {
  process.exit(1);
}
