import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { generateToneWav, probeMedia } from '../packages/compositor/src/index.js';
import { startStudioServer } from '../packages/studio-web/server/index.js';

const SLUG = '_verify_e2e_project';
const PROJECT_DIR = path.join(REPO_ROOT, 'projects', SLUG);
const STUDIO_PORT = 4395;

function parseJson(res: any) {
  const txt = (res.content || []).find((c: any) => c.type === 'text');
  assert(txt, 'Expected JSON text block');
  return JSON.parse(txt.text);
}

async function main() {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });

  const mcpClient = new Client({ name: 'verify-e2e', version: '0.1.0' });
  const mcpEntry = path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [mcpEntry, '--stdio'], cwd: REPO_ROOT });
  const studio = await startStudioServer(STUDIO_PORT, '127.0.0.1');

  const call = (name: string, args: Record<string, any>) =>
    mcpClient.callTool({ name, arguments: args }, { timeout: 600_000 });

  try {
    await mcpClient.connect(transport);

    // 1. Create project
    const created = parseJson(
      await call('project_create', { slug: SLUG, title: 'E2E Verification Film', aspect: '16:9', fps: 24, defaultEngine: 'EEVEE_NEXT' }),
    );
    assert.equal(created.ok, true);

    // 2. Write shared asset + shot + audio
    await call('asset_import', {
      slug: SLUG,
      destRelativePath: 'assets/monolith.py',
      content: `import bpy
from helpers import lookdev

def make_monolith(color=(0.15, 0.72, 0.95, 1.0)):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.8))
    obj = bpy.context.active_object
    obj.name = "Monolith"
    obj.scale = (0.6, 0.25, 1.4)
    obj.data.materials.append(lookdev.make_procedural_material("emissive_lightbox", color=color, emission_strength=3.2))
    return obj
`,
    });

    await call('shot_write', {
      slug: SLUG,
      relativePath: 'shots/s01_monolith.py',
      content: `import bpy
from helpers import lookdev, animation
from assets.monolith import make_monolith

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.8), mood="warm_key")
lookdev.add_wet_asphalt_floor(size=16.0)

m = make_monolith()
animation.spring_pop_in(m, start_frame=1, duration_frames=10, final_scale=(0.6, 0.25, 1.4))

cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (3.0, -3.0, 1.4), (2.2, -2.2, 1.1), m, 1, 48)
`,
    });

    await generateToneWav(path.join(PROJECT_DIR, 'assets', 'sfx', 'pulse.wav'), 2.0, 196);

    const sfxSearch = parseJson(await call('audio_sfx_search', { slug: SLUG, query: 'pulse' }));
    assert.equal(sfxSearch.count, 1);

    // 3. Describe & still
    const desc = parseJson(await call('blender_describe', { slug: SLUG, shotPath: 'shots/s01_monolith.py', frame: 24 }));
    assert.equal(desc.ok, true);

    const still: any = await call('blender_still', { slug: SLUG, shotPath: 'shots/s01_monolith.py', frames: [24], quality: 'draft' });
    assert(still.content.some((c: any) => c.type === 'image'));

    // 4. Write timeline & cut #1 (animatic) -> cut #2 (draft)
    await call('timeline_write', {
      slug: SLUG,
      timeline: {
        tracks: {
          video: [{ id: 's01_monolith', type: 'blender', sourcePath: 'shots/s01_monolith.py', startSec: 0, durationSec: 2.0 }],
          overlays: [],
          audio: [{ id: 'pulse', type: 'sfx', filePath: 'assets/sfx/pulse.wav', startSec: 0, durationSec: 2.0, volumeDb: -8 }],
        },
      },
    });

    const cutAnimatic = parseJson(await call('cut', { slug: SLUG, mode: 'animatic', message: 'e2e animatic' }));
    assert.equal(cutAnimatic.ok, true);
    console.log('E2E animatic cut:', cutAnimatic.cutHash);

    const cutDraft = parseJson(await call('cut', { slug: SLUG, mode: 'draft', message: 'e2e draft 1' }));
    assert.equal(cutDraft.ok, true);
    console.log('E2E draft cut:', cutDraft.cutHash);

    // 5. Studio annotation + notes_list + version_blame + notes_resolve + version_diff + deliver
    const noteRes = await fetch(`http://127.0.0.1:${STUDIO_PORT}/api/projects/${SLUG}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cutHash: cutDraft.cutHash,
        timestampSec: 1.0,
        frame: 24,
        shape: 'ellipse',
        bbox: { x: 0.35, y: 0.2, w: 0.3, h: 0.5 },
        text: 'Warm up the monolith glow',
      }),
    });
    assert.equal(noteRes.status, 201);
    const noteJson: any = await noteRes.json();

    const notesListed: any = await call('notes_list', { slug: SLUG, status: 'open' });
    assert.equal(notesListed.content.filter((c: any) => c.type === 'image').length, 2);

    const blame = parseJson(await call('version_blame', { slug: SLUG, timestampSec: 1.0 }));
    assert(blame.matches.some((m: any) => m.clipId === 's01_monolith'));

    const diff: any = await call('version_diff', { slug: SLUG, hashA: cutAnimatic.cutHash, hashB: cutDraft.cutHash });
    assert(diff.content.filter((c: any) => c.type === 'image').length >= 2);

    const resolved = parseJson(
      await call('notes_resolve', { slug: SLUG, noteIds: [noteJson.note.id], resolvedInCutHash: cutDraft.cutHash }),
    );
    assert.deepEqual(resolved.resolvedIds, [noteJson.note.id]);

    await call('draft_approve',{slug:SLUG,cutHash:cutDraft.cutHash,resolution:'1080p',userConfirmed:true});
    const delivered = parseJson(
      await call('deliver', { slug: SLUG, cutHash: cutDraft.cutHash, resolution: '1080p' }),
    );
    assert.equal(delivered.ok, true);
    const probeDeliv = await probeMedia(delivered.outPath);
    assert.equal(probeDeliv.width, 1920);
    assert.equal(probeDeliv.height, 1080);
    console.log('Delivered 1080p MP4 verified:', delivered.outPath, `${probeDeliv.sizeBytes} bytes`);

    console.log('Phase 6 verify:e2e PASSED!');
  } finally {
    await mcpClient.close().catch(() => {});
    await studio.close().catch(() => {});
    try {
      fs.rmSync(PROJECT_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
