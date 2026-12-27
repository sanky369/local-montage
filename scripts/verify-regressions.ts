import {approveDraft} from '@local-montage/compositor';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT, resolveFfmpegBin, resolveFfprobeBin, buildAugmentedEnv } from '../packages/shared/src/env.js';
import { TimelineSchema } from '../packages/shared/src/schemas.js';
import {
  BlenderClient,
  compileTimelineToMp4,
  computeDeliverySize,
  computeTimelineLayout,
  deliverCut,
  ensureProjectGitRepo,
  generateToneWav,
  probeMedia,
  resolveCutHash,
  runCut,
  runFfmpeg,
  transcribeAudio,
  validateGitRef,
  versionBlame,
  versionLog,
  versionRestore,
} from '../packages/compositor/src/index.js';
import { startStudioServer } from '../packages/studio-web/server/index.js';

const execFileAsync = promisify(execFile);
const SLUG = '_verify_regressions';
const PROJECT_DIR = path.join(REPO_ROOT, 'projects', SLUG);
const STUDIO_PORT = 4396;
const WORKER_PORT = 4397;
const WIDE_SLUG = '_verify_regressions_wide';
const WIDE_DIR = path.join(REPO_ROOT, 'projects', WIDE_SLUG);

/** RGB of one pixel of an image, or of the video frame at atSec. */
async function pixelRgb(file: string, x: number, y: number, atSec?: number): Promise<[number, number, number]> {
  const args = ['-v', 'error'];
  if (atSec !== undefined) args.push('-ss', atSec.toFixed(3));
  args.push('-i', file, '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  const { stdout } = await execFileAsync(resolveFfmpegBin()!, args, { env: buildAugmentedEnv(), encoding: 'buffer' });
  const b = stdout as unknown as Buffer;
  return [b[0], b[1], b[2]];
}

function maxChannelDiff(a: number[], b: number[]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/** Delete a test project folder; a folder that survives means some process still holds it. */
function removeProjectDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (err: any) {
    console.error(`[FAIL] could not remove ${dir}: ${err?.message || err}`);
  }
  if (fs.existsSync(dir)) {
    console.error(`[FAIL] teardown left ${dir} behind`);
    process.exitCode = 1;
  }
}

async function main() {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  fs.rmSync(WIDE_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(PROJECT_DIR, 'shots'), { recursive: true });
  fs.mkdirSync(path.join(PROJECT_DIR, 'assets', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(PROJECT_DIR, 'assets', 'sfx'), { recursive: true });
  fs.mkdirSync(path.join(PROJECT_DIR, '.montage', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT_DIR, '.montage', 'notes.json'), '[]\n', 'utf8');

  const cfg = {
    slug: SLUG,
    title: 'Regressions Film',
    width: 1080,
    height: 1920,
    fps: 24,
    aspect: '9:16' as const,
    audioSampleRate: 48000,
    defaultEngine: 'EEVEE_NEXT' as const,
  };
  fs.writeFileSync(path.join(PROJECT_DIR, 'project.json'), JSON.stringify(cfg, null, 2), 'utf8');

  fs.writeFileSync(path.join(PROJECT_DIR, 'assets', '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(PROJECT_DIR, 'assets', 'pkg', '__init__.py'), '', 'utf8');
  fs.writeFileSync(
    path.join(PROJECT_DIR, 'assets', 'pkg', 'mod.py'),
    `import bpy
from helpers import lookdev

def make_subject(color=(0.95, 0.55, 0.12, 1.0)):
    bpy.ops.mesh.primitive_cube_add(size=0.8, location=(0, 0, 0.5))
    obj = bpy.context.active_object
    obj.name = "Subject"
    obj.data.materials.append(lookdev.make_procedural_material("glossy_rubber", color=color))
    return obj
`,
    'utf8',
  );

  // Shot 1 imports via `from assets.pkg import mod` (tests P1-8 AST import resolution)
  fs.writeFileSync(
    path.join(PROJECT_DIR, 'shots', 's01_portrait.py'),
    `import bpy
from helpers import lookdev, animation
from assets.pkg import mod

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.5), mood="warm_key")
sub = mod.make_subject()

cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
bpy.context.collection.objects.link(cam)
cam.location = (2.6, -2.6, 1.5)
scene.camera = cam
animation.look_at_target(cam, (0, 0, 0.5))
`,
    'utf8',
  );

  // Write a 3.2 MB tracked binary blob to test P0-4 (git worktree deliver without ENOBUFS or Windows tar bug)
  fs.writeFileSync(path.join(PROJECT_DIR, 'assets', 'large_blob.bin'), crypto.randomBytes(3_200_000));

  ensureProjectGitRepo(PROJECT_DIR);

  const blender = new BlenderClient(`http://127.0.0.1:${WORKER_PORT}`);
  const studio = await startStudioServer(STUDIO_PORT, '127.0.0.1');

  try {
    // -------------------------------------------------------------------------
    // 1. P1-5 & P1-6 & P1-15 (look_at_target roll/aim, portrait describe/draft, worker token auth)
    // -------------------------------------------------------------------------
    await blender.ensureRunning();
    const unauthRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'x=1' }),
    });
    assert.equal(unauthRes.status, 401, 'Unauthenticated POST to worker must return 401');

    // N1: a second client (what a second MCP process is) must be able to use the running worker
    const secondClient = new BlenderClient(`http://127.0.0.1:${WORKER_PORT}`);
    const secondRun = await secondClient.run({ source: 'x = 1', clean: true });
    assert.equal(secondRun.ok, true, 'Second client must adopt the shared worker token');
    await secondClient.shutdown();
    assert((await blender.health(1500))?.ok, 'A non-owning client must not shut the shared worker down');
    console.log('[PASS] N1 second process shares the worker (token file) and cannot stop it');

    const aimCheck = await blender.run({
      clean: true,
      source: `
import bpy, math
from mathutils import Vector
from helpers import animation

bpy.ops.object.empty_add(location=(2.0, 3.0, 1.0))
parent = bpy.context.active_object
parent.rotation_euler = (0.4, -0.3, 0.7)

cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
bpy.context.collection.objects.link(cam)
cam.location = (3.0, -4.0, 2.5)
animation.look_at_target(cam, (0.0, 0.0, 0.5))

ldata = bpy.data.lights.new("Spot", type="SPOT")
spot = bpy.data.objects.new("Spot", ldata)
bpy.context.collection.objects.link(spot)
spot.location = (-2.0, -2.0, 4.0)
animation.look_at_target(spot, (0.0, 0.0, 0.5))

bpy.ops.mesh.primitive_cube_add(size=0.5, location=(1.0, 0.0, 0.0))
child = bpy.context.active_object
child.parent = parent
animation.look_at_target(child, (0.0, 0.0, 0.5))
bpy.context.view_layer.update()

def check_aim(obj, forward_local, target):
    wmat = obj.matrix_world.to_3x3().normalized()
    fwd = (wmat @ Vector(forward_local)).normalized()
    want = (Vector(target) - obj.matrix_world.translation).normalized()
    err_deg = math.degrees(fwd.angle(want))
    right = (wmat @ Vector((1, 0, 0))).normalized()
    roll_deg = abs(math.degrees(math.asin(max(-1.0, min(1.0, right.z)))))
    return err_deg, roll_deg

c_err, c_roll = check_aim(cam, (0, 0, -1), (0, 0, 0.5))
s_err, s_roll = check_aim(spot, (0, 0, -1), (0, 0, 0.5))
m_err, _ = check_aim(child, (0, 1, 0), (0, 0, 0.5))
assert c_err < 0.1 and c_roll < 0.1, f"Cam aim/roll failed: {c_err}, {c_roll}"
assert s_err < 0.1 and s_roll < 0.1, f"Spot aim/roll failed: {s_err}, {s_roll}"
assert m_err < 0.1, f"Parented child aim failed: {m_err}"
`,
    });
    assert.equal(aimCheck.ok, true);
    console.log('[PASS] P1-5 look_at_target aim & roll (<0.1 deg) + P1-15 worker auth (401)');

    // Check P1-6: portrait 9:16 vs landscape 16:9 frustum visibility & aspect-preserving draft
    const edgeShot = `
import bpy
bpy.ops.mesh.primitive_cube_add(size=0.6, location=(1.35, 0.0, 0.0))
bpy.context.active_object.name = "EdgeCube"
cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
bpy.context.collection.objects.link(cam)
cam.location = (0.0, -5.0, 0.0)
cam.rotation_euler = (1.5708, 0.0, 0.0)
bpy.context.scene.camera = cam
`;
    const descLand = await blender.describe({ source: edgeShot, clean: true, width: 1920, height: 1080, fps: 24 });
    const descPort = await blender.describe({ source: edgeShot, clean: true, width: 1080, height: 1920, fps: 24 });
    const cLand = descLand.scene.objects.find((o: any) => o.name === 'EdgeCube');
    const cPort = descPort.scene.objects.find((o: any) => o.name === 'EdgeCube');
    assert.equal(cLand.visibility.in_frame, 'full', 'EdgeCube should be full in 16:9');
    assert.notEqual(cPort.visibility.in_frame, 'full', 'EdgeCube should NOT be full in 9:16');

    const stillCine = await blender.still({
      source: edgeShot,
      clean: true,
      quality: 'draft',
      width: 2048,
      height: 858,
      outputDir: path.join(PROJECT_DIR, '.montage', 'tmp', 'cine_still'),
    });
    assert.equal(stillCine.render_profile.width, 640);
    assert.equal(stillCine.render_profile.height, 268);
    console.log('[PASS] P1-6 portrait frustum + aspect-preserving draft (640x268)');

    // -------------------------------------------------------------------------
    // 2. P0-2 & P0-3 (async /render + concurrent /health busy + queued still)
    // -------------------------------------------------------------------------
    const renderPromise = blender.render({
      scriptPath: path.join(PROJECT_DIR, 'shots', 's01_portrait.py'),
      shotId: 's01_portrait',
      projectDir: PROJECT_DIR,
      clean: true,
      frameStart: 1,
      frameEnd: 24,
      quality: 'draft',
      width: 1080,
      height: 1920,
      fps: 24,
      outputDir: path.join(PROJECT_DIR, '.montage', 'tmp', 'async_seq'),
    });
    await new Promise((r) => setTimeout(r, 600));
    const midHealth = await blender.health(1500);
    assert(midHealth?.ok, 'GET /health must respond while render is running');
    // Queue a still concurrently — must NOT kill the in-flight render!
    const queuedStillPromise = blender.still({
      scriptPath: path.join(PROJECT_DIR, 'shots', 's01_portrait.py'),
      shotId: 's01_portrait',
      projectDir: PROJECT_DIR,
      frames: [1],
      quality: 'draft',
      width: 1080,
      height: 1920,
      outputDir: path.join(PROJECT_DIR, '.montage', 'tmp', 'queued_still'),
    });
    const [renderOut, queuedStillOut] = await Promise.all([renderPromise, queuedStillPromise]);
    assert.equal(renderOut.frame_count, 24);
    assert(fs.existsSync(queuedStillOut.paths[0]));
    console.log('[PASS] P0-2/P0-3 async render + non-blocking /health + safe queuing');

    // -------------------------------------------------------------------------
    // 3. P0-5, P1-3, P1-1, P1-2 (Ducking + stereo 48kHz + concat-then-xfade + inSec > 0)
    // -------------------------------------------------------------------------
    const bedWav = path.join(PROJECT_DIR, 'assets', 'sfx', 'bed_stereo.wav');
    const monoVoiceWav = path.join(PROJECT_DIR, 'assets', 'sfx', 'voice_mono.wav');
    await generateToneWav(bedWav, 6.0, 220, 0.35);
    await runFfmpeg([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=22050:duration=1.5',
      '-ac',
      '1',
      '-af',
      'volume=0.4',
      monoVoiceWav,
    ]);

    const clipA = path.join(PROJECT_DIR, '.montage', 'tmp', 'clipA.mp4');
    const clipB = path.join(PROJECT_DIR, '.montage', 'tmp', 'clipB.mp4');
    const clipC = path.join(PROJECT_DIR, '.montage', 'tmp', 'clipC.mp4');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=24:d=2', '-pix_fmt', 'yuv420p', clipA]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=green:s=640x360:r=24:d=2', '-pix_fmt', 'yuv420p', clipB]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=24:d=2.4', '-pix_fmt', 'yuv420p', clipC]);

    const mixMp4 = path.join(PROJECT_DIR, '.montage', 'tmp', 'mix_check.mp4');
    await compileTimelineToMp4({
      width: 640,
      height: 360,
      fps: 24,
      audioSampleRate: 48000,
      videos: [
        { id: 'a', filePath: clipA, type: 'video', durationSec: 2.0 },
        { id: 'b', filePath: clipB, type: 'video', durationSec: 2.0 }, // hard cut
        { id: 'c', filePath: clipC, type: 'video', durationSec: 2.4, transitionIn: { type: 'fade', durationSec: 0.4 } }, // then xfade!
      ],
      overlays: [],
      audios: [
        // Mono voice placed FIRST, stereo ducked music SECOND
        { id: 'vo', type: 'voice', filePath: monoVoiceWav, startSec: 0, durationSec: 1.5, volumeDb: 0, fadeInSec: 0, fadeOutSec: 0 },
        { id: 'bed', type: 'music', filePath: bedWav, startSec: 0, durationSec: 6.0, volumeDb: -3, fadeInSec: 0, fadeOutSec: 0, duckUnderVoice: true },
      ],
      outPath: mixMp4,
      quality: 'draft',
    });

    // Probe audio stream channels & sample_rate
    const ffprobeBin = resolveFfprobeBin()!;
    const { stdout: probeOut } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_streams', mixMp4],
      { env: buildAugmentedEnv() },
    );
    const streams = JSON.parse(probeOut).streams;
    const aStream = streams.find((s: any) => s.codec_type === 'audio');
    assert.equal(aStream.channels, 2, 'Audio mix MUST be stereo');
    assert.equal(Number(aStream.sample_rate), 48000, 'Audio mix MUST be 48000 Hz');

    // Verify music energy at t=4.0..5.5s (well after 1.5s voice ends) is NOT silent!
    const ffmpegBin = resolveFfmpegBin()!;
    const { stderr: volStderr } = await execFileAsync(
      ffmpegBin,
      ['-ss', '4.0', '-t', '1.5', '-i', mixMp4, '-af', 'volumedetect', '-f', 'null', '-'],
      { env: buildAugmentedEnv() },
    );
    const meanMatch = volStderr.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
    assert(meanMatch, `Expected mean_volume from volumedetect: ${volStderr}`);
    const meanDb = Number.parseFloat(meanMatch[1]);
    assert(meanDb > -45, `Ducked music went silent after voice ended! mean_volume=${meanDb} dB`);
    console.log(`[PASS] P0-5/P1-3/P1-1 ducking (${meanDb} dB at 4.0s), stereo 48kHz, concat+xfade`);

    // Layout used by blame must equal what the compositor actually builds, also when a transition is
    // longer than 45% of the clip before it (running length 4s, next clip 2.4s, 2s fade -> 1.08s overlap)
    const longTrMp4 = path.join(PROJECT_DIR, '.montage', 'tmp', 'long_tr.mp4');
    const longTr = await compileTimelineToMp4({
      width: 640,
      height: 360,
      fps: 24,
      audioSampleRate: 48000,
      videos: [
        { id: 'a', filePath: clipA, type: 'video', durationSec: 2.0 },
        { id: 'b', filePath: clipB, type: 'video', durationSec: 2.0 },
        { id: 'c', filePath: clipC, type: 'video', durationSec: 2.4, transitionIn: { type: 'fade', durationSec: 2.0 } },
      ],
      overlays: [],
      audios: [],
      outPath: longTrMp4,
      quality: 'draft',
    });
    const layout = computeTimelineLayout(
      TimelineSchema.parse({
        version: 1,
        project: cfg,
        tracks: {
          video: [
            { id: 'a', type: 'footage', sourcePath: 'a.mp4', durationSec: 2.0 },
            { id: 'b', type: 'footage', sourcePath: 'b.mp4', durationSec: 2.0 },
            { id: 'c', type: 'footage', sourcePath: 'c.mp4', durationSec: 2.4, transitionIn: { type: 'fade', durationSec: 2.0 } },
          ],
          overlays: [],
          audio: [],
        },
      }),
    );
    const longTrProbe = await probeMedia(longTrMp4);
    assert(Math.abs(layout.totalDurationSec - 5.32) < 0.001, `layout total ${layout.totalDurationSec} != 5.32`);
    assert(Math.abs(layout.videoIntervals[2].startSec - 2.92) < 0.001, 'clip c must start at 2.92s in the layout');
    assert(Math.abs(longTr.durationSec - layout.totalDurationSec) < 0.09, `compositor reports ${longTr.durationSec}s, layout ${layout.totalDurationSec}s`);
    assert(Math.abs(longTrProbe.durationSec - layout.totalDurationSec) < 0.09, `file is ${longTrProbe.durationSec}s`);
    console.log(`[PASS] blame layout == compositor for long transitions (${longTrProbe.durationSec.toFixed(2)}s file)`);

    // Delivery size keeps the timeline's own shape
    assert.deepEqual(computeDeliverySize(1920, 1080, '4k'), { width: 3840, height: 2160, hfPreset: '4k' });
    assert.deepEqual(computeDeliverySize(1080, 1920, '1080p'), { width: 1080, height: 1920, hfPreset: 'portrait' });
    assert.deepEqual(computeDeliverySize(1080, 1080, '4k'), { width: 2160, height: 2160, hfPreset: '4k-square' });
    assert.deepEqual(computeDeliverySize(2048, 858, '1080p'), { width: 1920, height: 804, hfPreset: undefined });
    assert.deepEqual(computeDeliverySize(1080, 1350, '4k'), { width: 2160, height: 2700, hfPreset: undefined });

    // A 1000x420 project must deliver as 1920x806, not be forced to 16:9
    fs.mkdirSync(path.join(WIDE_DIR, 'assets'), { recursive: true });
    const wideCfg = { ...cfg, slug: WIDE_SLUG, title: 'Wide', width: 1000, height: 420, aspect: '16:9' as const };
    fs.writeFileSync(path.join(WIDE_DIR, 'project.json'), JSON.stringify(wideCfg, null, 2), 'utf8');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1000x420:r=24:d=1', '-pix_fmt', 'yuv420p', path.join(WIDE_DIR, 'assets', 'wide.mp4')]);
    fs.writeFileSync(
      path.join(WIDE_DIR, 'timeline.json'),
      JSON.stringify(
        TimelineSchema.parse({
          version: 1,
          project: wideCfg,
          tracks: { video: [{ id: 'w', type: 'footage', sourcePath: 'assets/wide.mp4', durationSec: 1.0 }], overlays: [], audio: [] },
        }),
        null,
        2,
      ),
      'utf8',
    );
    const wideCut = await runCut({ projectDir: WIDE_DIR, mode: 'draft', message: 'wide cut', blenderClient: blender });
    approveDraft(WIDE_DIR,wideCut.manifest!.hash,'1080p');
    const wideDelivered = await deliverCut({ projectDir: WIDE_DIR, cutHash: wideCut.manifest!.hash, resolution: '1080p', blenderClient: blender });
    assert.equal(wideDelivered.probe.width, 1920);
    assert.equal(wideDelivered.probe.height, 806);
    console.log('[PASS] deliver keeps a non-standard aspect ratio (1000x420 -> 1920x806)');

    // N4: an overlay smaller than the frame fills it with fit:'frame' and keeps its size with fit:'native'
    const smallOv = path.join(PROJECT_DIR, '.montage', 'tmp', 'ov_small.mp4');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=24:d=2', '-pix_fmt', 'yuv420p', smallOv]);
    const bottomRightLuma = async (fit: 'frame' | 'native') => {
      const outMp4 = path.join(PROJECT_DIR, '.montage', 'tmp', `ov_${fit}.mp4`);
      await compileTimelineToMp4({
        width: 640,
        height: 360,
        fps: 24,
        audioSampleRate: 48000,
        videos: [{ id: 'a', filePath: clipA, type: 'video', durationSec: 2.0 }],
        overlays: [{ id: 'ov', filePath: smallOv, type: 'video', startSec: 0, durationSec: 2, x: 0, y: 0, opacity: 1, fit }],
        audios: [],
        outPath: outMp4,
        quality: 'draft',
      });
      const { stdout } = await execFileAsync(
        ffmpegBin,
        ['-v', 'error', '-ss', '1', '-i', outMp4, '-frames:v', '1', '-vf', 'crop=16:16:600:330,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
        { env: buildAugmentedEnv(), encoding: 'buffer' },
      );
      return (stdout as unknown as Buffer)[0];
    };
    assert((await bottomRightLuma('frame')) > 200, "fit:'frame' overlay must cover the whole frame");
    assert((await bottomRightLuma('native')) < 150, "fit:'native' overlay must keep its own size");
    console.log('[PASS] N4 overlay fit frame/native');

    // -------------------------------------------------------------------------
    // 4. P0-1, P0-4, P1-2, P1-7, P1-8, P1-9, P1-10, P1-13, P1-15
    // -------------------------------------------------------------------------
    const tl = TimelineSchema.parse({
      version: 1,
      project: cfg,
      textures: [],
      tracks: {
        video: [
          { id: 's01', type: 'blender', sourcePath: 'shots/s01_portrait.py', startSec: 0, durationSec: 1.0, inSec: 0.5, engine: 'EEVEE_NEXT' },
        ],
        overlays: [],
        audio: [
          { id: 'bed', type: 'music', filePath: 'assets/sfx/bed_stereo.wav', startSec: 0, durationSec: 1.0, volumeDb: -6, fadeInSec: 0, fadeOutSec: 0 },
        ],
      },
      cues: [],
    });
    fs.writeFileSync(path.join(PROJECT_DIR, 'timeline.json'), JSON.stringify(tl, null, 2), 'utf8');

    // Cut 1 (also exercises P1-2 inSec > 0 on Blender shot!)
    const cut1 = await runCut({ projectDir: PROJECT_DIR, mode: 'draft', message: 'reg cut 1', blenderClient: blender });
    const h1 = cut1.manifest!.hash;
    assert.equal(h1.length, 8);

    // P0-1: Studio /api/projects/:slug/cuts MUST list h1 with hasCutArtifact: true
    const studioCutsRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/${SLUG}/cuts`);
    assert.equal(studioCutsRes.status, 200);
    const studioCutsJson: any = await studioCutsRes.json();
    const foundCut = studioCutsJson.cuts.find((c: any) => c.hash === h1);
    assert(foundCut && foundCut.hasCutArtifact === true, 'Studio /cuts must find 8-char cut artifact');
    const vidRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/${SLUG}/cuts/${h1.slice(0, 7)}/video`);
    assert.equal(vidRes.status, 200, '7-char prefix lookup must resolve cleanly');
    console.log('[PASS] P0-1 Studio cut listing + 7/8-char hash resolution + P1-2 inSec>0 Blender');

    // P1-13: Studio note creation draws box on fullFramePath & matches frame
    const noteRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/${SLUG}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cutHash: h1,
        timestampSec: 0.5,
        frame: 12,
        shape: 'rect',
        bbox: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        text: 'Check portrait center',
      }),
    });
    assert.equal(noteRes.status, 201);
    const noteBody: any = await noteRes.json();
    assert(fs.existsSync(noteBody.note.fullFramePath));
    assert(fs.existsSync(noteBody.note.cropFramePath));
    // The annotated frame must be the cut's own frame with the box drawn on it, and the crop the padded region
    const fullProbe = await probeMedia(noteBody.note.fullFramePath);
    const cropProbe = await probeMedia(noteBody.note.cropFramePath);
    const cutMp4 = path.join(PROJECT_DIR, '.montage', 'cuts', h1, 'cut.mp4');
    const cutProbe = await probeMedia(cutMp4);
    assert.equal(fullProbe.width, cutProbe.width, 'annotated frame must have the cut width');
    assert.equal(fullProbe.height, cutProbe.height, 'annotated frame must have the cut height');
    const fw = fullProbe.width;
    const fh = fullProbe.height;
    const edgePx = await pixelRgb(noteBody.note.fullFramePath, Math.round(fw * 0.25) + 1, Math.round(fh * 0.5));
    assert(maxChannelDiff(edgePx, [245, 158, 11]) < 45, `box edge must be amber, got rgb(${edgePx})`);
    const centerNote = await pixelRgb(noteBody.note.fullFramePath, Math.round(fw * 0.5), Math.round(fh * 0.5));
    const centerCut = await pixelRgb(cutMp4, Math.round(fw * 0.5), Math.round(fh * 0.5), 0.5);
    assert(maxChannelDiff(centerNote, centerCut) < 14, `frame content changed: note rgb(${centerNote}) vs cut rgb(${centerCut})`);
    assert(maxChannelDiff(centerNote, [245, 158, 11]) > 45, 'the box must be an outline, not a filled rectangle');
    assert(Math.abs(cropProbe.width - fw * 0.65) <= 4, `crop width ${cropProbe.width} != 65% of ${fw}`);
    assert(Math.abs(cropProbe.height - fh * 0.65) <= 4, `crop height ${cropProbe.height} != 65% of ${fh}`);

    // P1-15: Traversal slug & foreign Origin rejected by Studio
    const foreignRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(foreignRes.status, 403);
    const badSlugRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/bad..slug/cuts`);
    assert.equal(badSlugRes.status, 400);
    console.log('[PASS] P1-13 Studio note + P1-15 Studio Origin/slug guards');

    // N3: lookups for unknown projects / cuts answer 404 and create nothing
    const ghostDir = path.join(REPO_ROOT, 'projects', '_ghost_regression');
    fs.rmSync(ghostDir, { recursive: true, force: true });
    const ghostRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/_ghost_regression/cuts/abcdef12/video`);
    assert.equal(ghostRes.status, 404, 'Unknown project must be 404');
    assert.equal(fs.existsSync(ghostDir), false, 'A GET must never create a project folder');
    const badCutRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/${SLUG}/cuts/abcdef12/poster`);
    assert.equal(badCutRes.status, 404, 'Unknown cut hash must be 404');
    console.log('[PASS] N3 Studio lookups are side-effect free (404)');

    // P1-8: Editing `assets/pkg/mod.py` (imported via `from assets.pkg import mod`) MUST invalidate s01!
    fs.writeFileSync(
      path.join(PROJECT_DIR, 'assets', 'pkg', 'mod.py'),
      fs.readFileSync(path.join(PROJECT_DIR, 'assets', 'pkg', 'mod.py'), 'utf8').replace('0.95, 0.55', '0.15, 0.90'),
      'utf8',
    );
    const cut2 = await runCut({ projectDir: PROJECT_DIR, mode: 'draft', message: 'reg cut 2: mod.py edit', blenderClient: blender });
    assert(cut2.renderedShots.includes('s01'), 'from assets.pkg import mod edit must invalidate s01!');

    // P1-7: Corrupt/truncate cached mp4 -> next cut MUST re-render s01 instead of cache hit
    const cacheDir = path.join(PROJECT_DIR, '.montage', 'cache');
    const cachedMp4s = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.mp4'));
    assert(cachedMp4s.length > 0, 'expected cached shot files');
    for (const f of cachedMp4s) {
      // Truncate the media but KEEP its sidecar: the entry still looks complete by name
      assert(fs.existsSync(path.join(cacheDir, f.replace(/\.mp4$/, '.json'))), 'cache entry must have a sidecar');
      const p = path.join(cacheDir, f);
      fs.truncateSync(p, Math.floor(fs.statSync(p).size / 2));
    }
    const cut3 = await runCut({ projectDir: PROJECT_DIR, mode: 'draft', message: 'reg cut 3: corrupt cache', blenderClient: blender });
    assert(cut3.renderedShots.includes('s01'), 'A truncated cache file with its sidecar intact must re-render!');
    console.log('[PASS] P1-7 atomic cache + P1-8 Python AST pkg dependency invalidation');

    // P0-4 & P1-9: deliverCut on 3.2MB tracked repo (git worktree)
    // A final cut at delivery size must be reused by deliver: the worktree checkout has to be
    // byte-identical to the project (no line-ending conversion), or every cache key changes.
    approveDraft(PROJECT_DIR,cut3.manifest!.hash,'1080p');
    const cutFinal = await runCut({ projectDir: PROJECT_DIR, mode: 'final', message: 'reg cut final', blenderClient: blender });
    assert(cutFinal.renderedShots.includes('s01'), 'final cut renders s01 once');
    const delivered = await deliverCut({
      projectDir: PROJECT_DIR,
      cutHash: cut3.manifest!.hash,
      resolution: '1080p',
      blenderClient: blender,
    });
    assert.deepEqual(delivered.renderedShots, [], 'deliver must reuse the shots the final cut already rendered');
    assert(delivered.cachedShots.includes('s01'), 'deliver must report s01 as a cache hit');
    const delProbe = await probeMedia(delivered.outPath);
    assert.equal(delProbe.width, 1080);
    assert.equal(delProbe.height, 1920);
    const leftoverWorktrees = fs
      .readdirSync(path.join(PROJECT_DIR, '.montage', 'tmp'))
      .filter((f) => f.startsWith('deliver_'));
    assert.deepEqual(leftoverWorktrees, [], 'deliver worktree folder must be removed (worker must not hold it as cwd)');
    console.log('[PASS] P0-4/P1-9 git worktree deliver with 3.2MB tracked file -> 1080x1920 MP4, worktree removed, final-cut shots reused');

    // P1-10: versionRestore with --no-overlay removes later files and snapshots dirty edits
    const addedLater = path.join(PROJECT_DIR, 'shots', 'extra_later.py');
    fs.writeFileSync(addedLater, '# added later\n', 'utf8');
    await runCut({ projectDir: PROJECT_DIR, mode: 'draft', message: 'reg cut 4: extra file', blenderClient: blender });
    fs.writeFileSync(path.join(PROJECT_DIR, 'shots', 'dirty_wip.txt'), 'unsaved wip', 'utf8');
    versionRestore(PROJECT_DIR, h1);
    assert.equal(fs.existsSync(addedLater), false, 'versionRestore (--no-overlay) must remove files added after targetHash');
    const logAfter = versionLog(PROJECT_DIR, 10);
    assert(logAfter.cuts.some((c) => c.message.includes('wip: auto-snapshot')), 'Dirty WIP must be auto-snapshotted');
    console.log('[PASS] P1-10 safe versionRestore with WIP snapshot & --no-overlay');

    // Ancestry refs are accepted; option-like and range refs are still refused
    const headHash = resolveCutHash(PROJECT_DIR, 'HEAD');
    const parentHash = resolveCutHash(PROJECT_DIR, 'HEAD~1');
    assert.equal(parentHash.length, 8);
    assert.notEqual(parentHash, headHash);
    assert.equal(resolveCutHash(PROJECT_DIR, 'HEAD^'), parentHash);
    assert.equal(versionBlame(PROJECT_DIR, 0.2, 'HEAD~1').cutHash, parentHash);
    for (const bad of ['--upload-pack=x', 'a..b', 'HEAD~1;rm', 'HEAD@{1}', '']) {
      assert.throws(() => validateGitRef(bad), `ref "${bad}" must be refused`);
    }
    console.log('[PASS] git refs: HEAD~1 / HEAD^ resolve, unsafe refs refused');

    // P1-14: transcribeAudio invokes hyperframes.mjs cleanly without Windows space-in-path shell error
    // Two outcomes are correct: a transcript, or the explicit "no engine installed" error. Anything
    // else (spawn failure, path split on spaces, a silent empty result) fails.
    let transcript: Awaited<ReturnType<typeof transcribeAudio>> | null = null;
    let transcribeErr = '';
    try {
      transcript = await transcribeAudio(bedWav);
    } catch (err: any) {
      transcribeErr = String(err?.message || err);
    }
    if (transcript) {
      assert(Array.isArray(transcript.words), 'transcript must carry a words array');
      console.log(`[PASS] P1-14 audio_transcribe ran (${transcript.engine}, ${transcript.words.length} words)`);
    } else {
      assert(
        /No local transcription engine is available/.test(transcribeErr),
        `transcribe failed for an unexpected reason: ${transcribeErr}`,
      );
      console.log('[PASS] P1-14 audio_transcribe reached the CLI and reported that no engine is installed');
    }
    assert.equal(fs.existsSync(path.join(path.dirname(bedWav), '.tmp_transcribe')), false, 'transcribe must not write into the project');

    console.log('\nALL REGRESSION CHECKS PASSED!');
  } finally {
    await studio.close().catch(() => {});
    await blender.shutdown().catch(() => {});
    removeProjectDir(PROJECT_DIR);
    removeProjectDir(WIDE_DIR);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
