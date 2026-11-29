import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { TimelineSchema } from '../packages/shared/src/schemas.js';
import { BlenderClient, ensureProjectGitRepo, runCut } from '../packages/compositor/src/index.js';
import { startStudioServer } from '../packages/studio-web/server/index.js';

const TEST_SLUG = '_verify_studio_test';
const TEST_PROJECT_DIR = path.join(REPO_ROOT, 'projects', TEST_SLUG);
const STUDIO_PORT = 4390;
const STUDIO_URL = `http://127.0.0.1:${STUDIO_PORT}`;

async function main() {
  fs.rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(TEST_PROJECT_DIR, 'shots'), { recursive: true });
  fs.mkdirSync(path.join(TEST_PROJECT_DIR, 'assets', 'textures'), { recursive: true });
  fs.mkdirSync(path.join(TEST_PROJECT_DIR, '.montage', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(TEST_PROJECT_DIR, '.montage', 'notes.json'), '[]\n', 'utf8');

  const cfg = {
    slug: TEST_SLUG,
    title: 'Studio Verification Film',
    width: 1920,
    height: 1080,
    fps: 24,
    aspect: '16:9' as const,
    audioSampleRate: 48000,
    defaultEngine: 'EEVEE_NEXT' as const,
  };
  fs.writeFileSync(path.join(TEST_PROJECT_DIR, 'project.json'), JSON.stringify(cfg, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(TEST_PROJECT_DIR, 'shots', 's01_box.py'),
    `import bpy
from helpers import lookdev, animation
scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.5), mood="warm_key")
lookdev.add_wet_asphalt_floor(size=12.0)
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.5))
cube = bpy.context.active_object
cube.data.materials.append(lookdev.make_procedural_material("glossy_rubber"))
cam_data = bpy.data.cameras.new("Cam")
cam = bpy.data.objects.new("Cam", cam_data)
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (2.5, -2.5, 1.5), (2.2, -2.2, 1.3), cube, 1, 24)
`,
    'utf8',
  );
  const tl = TimelineSchema.parse({
    version: 1,
    project: cfg,
    textures: [],
    tracks: {
      video: [{ id: 's01_box', type: 'blender', sourcePath: 'shots/s01_box.py', startSec: 0, durationSec: 1.0 }],
      overlays: [],
      audio: [],
    },
    cues: [],
  });
  fs.writeFileSync(path.join(TEST_PROJECT_DIR, 'timeline.json'), JSON.stringify(tl, null, 2), 'utf8');
  ensureProjectGitRepo(TEST_PROJECT_DIR);

  const blender = new BlenderClient('http://127.0.0.1:4394');
  let studio: Awaited<ReturnType<typeof startStudioServer>> | null = null;
  let mcpClient: Client | null = null;

  try {
    const cut = await runCut({
      projectDir: TEST_PROJECT_DIR,
      mode: 'draft',
      message: 'studio verify cut',
      blenderClient: blender,
    });
    const cutHash = cut.manifest!.hash;

    studio = await startStudioServer(STUDIO_PORT, '127.0.0.1');

    // 1. Verify HTTP 200 on /
    const rootRes = await fetch(`${STUDIO_URL}/`);
    assert.equal(rootRes.status, 200);
    const html = await rootRes.text();
    assert(html.includes('local-montage Review Studio'));

    // 2. Submit test region annotation via POST /api/projects/:slug/notes
    const noteRes = await fetch(`${STUDIO_URL}/api/projects/${TEST_SLUG}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cutHash,
        timestampSec: 0.4,
        frame: 10,
        shape: 'rect',
        bbox: { x: 0.3, y: 0.25, w: 0.4, h: 0.45 },
        text: 'Make the cube warmer gold',
      }),
    });
    assert.equal(noteRes.status, 201);
    const noteBody: any = await noteRes.json();
    assert.equal(noteBody.ok, true);
    const fullPng = noteBody.note.fullFramePath;
    const cropPng = noteBody.note.cropFramePath;
    assert(fs.existsSync(fullPng), 'Full frame PNG missing');
    assert(fs.existsSync(cropPng), 'Cropped region PNG missing');
    const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    assert.deepEqual(fs.readFileSync(fullPng).subarray(0, 8), pngMagic);
    assert.deepEqual(fs.readFileSync(cropPng).subarray(0, 8), pngMagic);
    console.log('Studio annotation PNGs created:', fullPng, cropPng);

    // 3. Call MCP notes_list tool and verify inline base64 PNGs for BOTH full and crop
    const serverEntry = path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js');
    mcpClient = new Client({ name: 'verify-studio-mcp', version: '0.1.0' });
    await mcpClient.connect(
      new StdioClientTransport({ command: process.execPath, args: [serverEntry, '--stdio'], cwd: REPO_ROOT }),
    );
    const notesToolRes: any = await mcpClient.callTool({
      name: 'notes_list',
      arguments: { slug: TEST_SLUG, status: 'open' },
    });
    const textBlk = notesToolRes.content.find((c: any) => c.type === 'text');
    const parsed = JSON.parse(textBlk.text);
    assert.equal(parsed.count, 1);
    const imgs = notesToolRes.content.filter((c: any) => c.type === 'image' && c.mimeType === 'image/png');
    assert.equal(imgs.length, 2, 'notes_list MUST return both fullFramePng and croppedRegionPng inline');
    console.log('MCP notes_list returned inline PNG blocks:', imgs.map((i: any) => i.data.length));

    console.log('Phase 5 verify:studio PASSED!');
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (studio) await studio.close().catch(() => {});
    await blender.shutdown().catch(() => {});
    try {
      fs.rmSync(TEST_PROJECT_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
