import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  REPO_ROOT,
  buildAugmentedEnv,
  resolveBlenderBin,
  resolveFfmpegBin,
  resolveFfprobeBin,
} from '../packages/shared/src/env.js';

interface CheckResult {
  name: string;
  required: boolean;
  ok: boolean;
  detail: string;
}

const results: CheckResult[] = [];
const env = buildAugmentedEnv();

function runCmd(cmd: string, args: string[], useShell = false): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: useShell,
      timeout: 30000,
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

// 3. Blender + GPU backend + Python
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
import bpy, sys, json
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
print('DOCTOR_BLENDER:' + json.dumps({'version': v, 'python': py, 'engines': engines, 'gpu_backend': gpu_backend, 'gpu_devices': gpu_devices}))
`;
  const bRes = runCmd(blenderBin, ['--background', '--factory-startup', '--python-expr', probeScript]);
  const line = bRes.stdout.split(/\r?\n/).find((l) => l.startsWith('DOCTOR_BLENDER:'));
  if (line) {
    const info = JSON.parse(line.slice('DOCTOR_BLENDER:'.length));
    results.push({
      name: 'Blender',
      required: true,
      ok: true,
      detail: `${info.version} (${blenderBin}) | Py ${info.python} | Cycles ${info.gpu_backend}: ${info.gpu_devices.join(', ') || 'CPU'}`,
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
  const nvencTest = runCmd(ffmpegBin, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=0.2:size=256x256:rate=24',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'h264_nvenc',
    '-f',
    'null',
    '-',
  ]);
  const x264Test = runCmd(ffmpegBin, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=0.2:size=256x256:rate=24',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-f',
    'null',
    '-',
  ]);
  const encList = [nvencTest.ok ? 'h264_nvenc' : null, x264Test.ok ? 'libx264' : null].filter(Boolean);
  results.push({
    name: 'FFmpeg / FFprobe',
    required: true,
    ok: ver.ok && encList.length > 0,
    detail: `${firstLine} (${ffmpegBin}) | Encoders: ${encList.join(', ') || 'none'}`,
  });
}

// 5. HyperFrames CLI
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const hfRes = runCmd(npxCmd, ['--no-install', 'hyperframes', '--version'], process.platform === 'win32');
results.push({
  name: 'HyperFrames CLI',
  required: true,
  ok: hfRes.ok,
  detail: hfRes.ok ? `v${hfRes.stdout}` : hfRes.stderr || 'Not installed',
});

// 6. Optional Whisper & BYOK keys
const whisperRes = runCmd(process.platform === 'win32' ? 'where' : 'which', ['faster-whisper']);
const whisperStd = runCmd(process.platform === 'win32' ? 'where' : 'which', ['whisper']);
results.push({
  name: 'Local Whisper (optional)',
  required: false,
  ok: whisperRes.ok || whisperStd.ok,
  detail: whisperRes.ok ? 'faster-whisper found' : whisperStd.ok ? 'whisper found' : 'Not on PATH (will use hyperframes transcribe fallback)',
});

const hasEleven = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
const hasFal = Boolean(process.env.FAL_KEY?.trim());
results.push({
  name: 'BYOK Audio Keys (optional)',
  required: false,
  ok: hasEleven || hasFal,
  detail: `ELEVENLABS_API_KEY=${hasEleven ? 'set' : 'unset'}, FAL_KEY=${hasFal ? 'set' : 'unset'}`,
});

// Check .env creation hint
const envPath = path.join(REPO_ROOT, '.env');
console.log('\nlocal-montage Environment Doctor\n================================');
let failedRequired = false;
for (const r of results) {
  const tag = r.ok ? '[PASS]' : r.required ? '[FAIL]' : '[INFO]';
  if (!r.ok && r.required) failedRequired = true;
  console.log(`${tag} ${r.name.padEnd(28)} ${r.detail}`);
}
console.log(`\nRepo root: ${REPO_ROOT}`);
console.log(`.env file: ${fs.existsSync(envPath) ? 'present' : 'missing (copy .env.example to .env)'}\n`);

if (failedRequired) {
  process.exit(1);
}
