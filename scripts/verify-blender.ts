import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:path';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO_ROOT, resolveBlenderBin } from '../packages/shared/src/env.js';

const PORT = 4392;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WORKER_PY = path.join(REPO_ROOT, 'packages', 'blender-worker', 'worker.py');
const TMP_DIR = path.join(REPO_ROOT, '.tools', 'verify_blender_tmp');

async function waitForHealth(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for Blender worker /health');
}

async function postJson(route: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function main() {
  const blenderBin = resolveBlenderBin();
  assert(blenderBin, 'Blender binary must be resolved');
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  console.log(`Starting Blender worker: ${blenderBin}`);
  const proc = spawn(
    blenderBin,
    ['--background', '--factory-startup', '--python', WORKER_PY, '--', '--port', String(PORT)],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let logs = '';
  proc.stdout.on('data', (d) => (logs += d.toString()));
  proc.stderr.on('data', (d) => (logs += d.toString()));

  try {
    const health = await waitForHealth();
    console.log('Health:', health);
    assert.equal(health.ok, true);
    assert(health.blender_version.startsWith('5.3'), `Expected Blender 5.3, got ${health.blender_version}`);

    // 1. Deliberately broken Python script -> structured JSON error on HTTP 400
    const brokenRes = await postJson('/run', {
      shot_id: 'broken_test',
      clean: true,
      source: 'x = 10\ny = 0\nz = x / y\n',
    });
    console.log('Broken script response:', brokenRes.status, brokenRes.data.error_type, 'line:', brokenRes.data.line);
    assert.equal(brokenRes.status, 400);
    assert.equal(brokenRes.data.ok, false);
    assert.equal(brokenRes.data.error_type, 'ZeroDivisionError');
    assert.equal(brokenRes.data.line, 3);
    assert(brokenRes.data.traceback.includes('ZeroDivisionError'));

    // 2. Valid 3D scene using helpers.lookdev + helpers.animation -> describe + still
    const validScript = `
import bpy
from helpers import lookdev, animation

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.5), mood="warm_key")
lookdev.add_wet_asphalt_floor(size=20.0)

bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.5))
cube = bpy.context.active_object
cube.name = "HeroCube"
cube.data.materials.append(lookdev.make_procedural_material("glossy_rubber"))
animation.spring_pop_in(cube, start_frame=1, duration_frames=12)

# Off-frame object to verify frustum visibility flags (in front of camera plane, far to the right)
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.5, location=(25.0, 25.0, 0.5))
off_obj = bpy.context.active_object
off_obj.name = "FarSphere"

cam_data = bpy.data.cameras.new("MainCam")
cam = bpy.data.objects.new("MainCam", cam_data)
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (3.2, -3.2, 1.8), (2.4, -2.4, 1.4), cube, 1, 24)
`;
    const descRes = await postJson('/describe', {
      shot_id: 'valid_test',
      clean: true,
      frame: 12,
      source: validScript,
    });
    assert.equal(descRes.status, 200, JSON.stringify(descRes.data));
    assert.equal(descRes.data.ok, true);
    const hero = descRes.data.scene.objects.find((o: any) => o.name === 'HeroCube');
    const far = descRes.data.scene.objects.find((o: any) => o.name === 'FarSphere');
    assert(hero, 'HeroCube missing from /describe');
    assert(far, 'FarSphere missing from /describe');
    console.log('HeroCube visibility:', hero.visibility);
    console.log('FarSphere visibility:', far.visibility);
    assert(hero.visibility.in_frame === 'full' || hero.visibility.in_frame === 'partial');
    assert.equal(far.visibility.in_frame, 'outside');

    const stillRes = await postJson('/still', {
      frames: [12],
      quality: 'draft',
      engine: 'EEVEE_NEXT',
      output_dir: path.join(TMP_DIR, 'stills'),
    });
    assert.equal(stillRes.status, 200, JSON.stringify(stillRes.data));
    const pngPath = stillRes.data.paths[0];
    assert(fs.existsSync(pngPath), `Still PNG not written: ${pngPath}`);
    const buf = fs.readFileSync(pngPath);
    // Check PNG magic header
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    console.log(`Still PNG rendered: ${pngPath} (${buf.length} bytes) in ${stillRes.data.elapsed_ms}ms`);

    await postJson('/shutdown', {}).catch(() => {});
    console.log('Phase 2 verify:blender PASSED!');
  } finally {
    if (!proc.killed) {
      proc.kill();
    }
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    if (logs && process.exitCode) {
      console.error(logs);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
