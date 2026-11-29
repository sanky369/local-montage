/**
 * Environment doctor.
 *
 *   npm run doctor            report what is installed
 *   npm run doctor -- --fix   also install the missing pieces that can be installed automatically
 *                             (KaTeX, the Camera Shakify Blender extension, the Parakeet speech model),
 *                             then check again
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
  /** How to install it when missing; used by --fix */
  fix?: Fix;
}

const env = buildAugmentedEnv();
const isWin = process.platform === 'win32';
const npxCmd = isWin ? 'npx.cmd' : 'npx';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const SHAKIFY = 'bl_ext.blender_org.camera_shakify';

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

function fixHint(fix: Fix): string {
  const q = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  const cmd = q(fix.cmd.replace(/\.cmd$/, ''));
  // PowerShell needs the call operator to run a quoted path
  return `${cmd.startsWith('"') ? '& ' : ''}${cmd} ${fix.args.map(q).join(' ')}`;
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
shakify = any(m.__name__ == '${SHAKIFY}' for m in addon_utils.modules())
print('DOCTOR_BLENDER:' + json.dumps({'version': v, 'python': py, 'engines': engines, 'gpu_backend': gpu_backend, 'gpu_devices': gpu_devices, 'shakify': shakify}))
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
    const fix = r.fix!;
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
