import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { startHttpMcpServer } from '../packages/mcp-server/src/index.js';

const TEST_SLUG = '_verify_mcp_smoke';
const TEST_PROJECT_DIR = path.join(REPO_ROOT, 'projects', TEST_SLUG);

function parseJsonText(res: any) {
  const textBlock = (res.content || []).find((c: any) => c.type === 'text');
  assert(textBlock, 'Expected text content block in MCP tool response');
  return JSON.parse(textBlock.text);
}

async function main() {
  fs.rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });

  const serverEntry = path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, '--stdio'],
    cwd: REPO_ROOT,
  });
  const client = new Client({ name: 'verify-mcp-client', version: '0.1.0' });

  let httpHandle: Awaited<ReturnType<typeof startHttpMcpServer>> | null = null;

  try {
    await client.connect(transport);
    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    console.log(`Registered MCP tools (${names.length}):`, names.join(', '));
    for (const reqTool of [
      'project_create',
      'template_list',
      'template_get',
      'template_save',
      'template_delete',
      'shot_write',
      'timeline_write',
      'blender_describe',
      'blender_still',
      'hyperframes_check',
      'texture_render',
      'cut',
      'deliver',
      'notes_list',
      'notes_resolve',
      'version_log',
      'version_diff',
      'version_branch',
      'version_restore',
      'version_blame',
      'audio_transcribe',
      'audio_sfx_search',
      'audio_generate',
    ]) {
      assert(names.includes(reqTool), `Missing expected MCP tool: ${reqTool}`);
    }

    // 1. project_create
    const createRes = parseJsonText(
      await client.callTool({
        name: 'project_create',
        arguments: { slug: TEST_SLUG, title: 'MCP Smoke Film', aspect: '16:9', fps: 24, defaultEngine: 'EEVEE_NEXT' },
      }),
    );
    assert.equal(createRes.ok, true);

    // 2. shot_write
    const shotCode = `import bpy
from helpers import lookdev, animation

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.5), mood="warm_key")
lookdev.add_wet_asphalt_floor(size=12.0)

bpy.ops.mesh.primitive_cube_add(size=0.9, location=(0, 0, 0.5))
cube = bpy.context.active_object
cube.name = "McpHero"
cube.data.materials.append(lookdev.make_procedural_material("glossy_rubber", color=(0.95, 0.4, 0.1, 1.0)))
animation.ease_in_out(cube, "rotation_euler", [(1, (0, 0, 0)), (24, (0, 0, 1.2))])

cam_data = bpy.data.cameras.new("Cam")
cam = bpy.data.objects.new("Cam", cam_data)
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (2.6, -2.6, 1.5), (2.2, -2.2, 1.3), cube, 1, 24)
`;
    const writeRes = parseJsonText(
      await client.callTool({
        name: 'shot_write',
        arguments: { slug: TEST_SLUG, relativePath: 'shots/s01_hero.py', content: shotCode },
      }),
    );
    assert.equal(writeRes.ok, true);

    // 3. blender_describe
    const descRes = parseJsonText(
      await client.callTool({
        name: 'blender_describe',
        arguments: { slug: TEST_SLUG, shotPath: 'shots/s01_hero.py', frame: 12 },
      }),
    );
    assert.equal(descRes.ok, true);
    const hero = descRes.scene.objects.find((o: any) => o.name === 'McpHero');
    assert(hero && (hero.visibility.in_frame === 'full' || hero.visibility.in_frame === 'partial'));

    // 4. blender_still -> MUST return inline base64 PNG image block
    const stillToolRes: any = await client.callTool({
      name: 'blender_still',
      arguments: { slug: TEST_SLUG, shotPath: 'shots/s01_hero.py', frames: [12], quality: 'draft' },
    });
    const stillJson = parseJsonText(stillToolRes);
    assert.equal(stillJson.ok, true);
    const stillImgs = (stillToolRes.content || []).filter((c: any) => c.type === 'image' && c.mimeType === 'image/png');
    assert.equal(stillImgs.length, 1, 'blender_still must return 1 inline PNG image block');
    assert(stillImgs[0].data.length > 1000, 'Expected non-empty base64 PNG');
    console.log('blender_still returned inline PNG base64 bytes:', stillImgs[0].data.length);

    // 5. timeline_write + cut -> MUST return 4 filmstrip PNG blocks
    await client.callTool({
      name: 'timeline_write',
      arguments: {
        slug: TEST_SLUG,
        timeline: {
          tracks: {
            video: [
              { id: 's01_hero', type: 'blender', sourcePath: 'shots/s01_hero.py', startSec: 0, durationSec: 1.0 },
            ],
            overlays: [],
            audio: [],
          },
        },
      },
    });

    const cutProgress: Array<{ progress: number; total?: number }> = [];
    const cutToolRes: any = await client.callTool(
      {
        name: 'cut',
        arguments: { slug: TEST_SLUG, mode: 'draft', message: 'mcp smoke cut 1' },
      },
      { onprogress: (p: any) => cutProgress.push(p), timeout: 600_000, resetTimeoutOnProgress: true } as any,
    );
    assert(cutProgress.length >= 2, `cut must emit progress notifications (got ${cutProgress.length})`);
    console.log('cut progress notifications:', cutProgress.length);
    const cutJson = parseJsonText(cutToolRes);
    assert.equal(cutJson.ok, true);
    assert(cutJson.cutHash, 'Expected cutHash');
    const stripImgs = (cutToolRes.content || []).filter((c: any) => c.type === 'image' && c.mimeType === 'image/png');
    assert.equal(stripImgs.length, 4, 'cut must return 4 filmstrip PNG blocks');
    console.log('cut succeeded:', cutJson.cutHash, 'studioUrl:', cutJson.studioUrl);

    // 6. version_log
    const logJson = parseJsonText(
      await client.callTool({ name: 'version_log', arguments: { slug: TEST_SLUG } }),
    );
    assert(logJson.cuts.length >= 2);

    // 7. Streamable HTTP MCP check
    httpHandle = await startHttpMcpServer(4391, '127.0.0.1');
    const httpClient = new Client({ name: 'verify-mcp-http', version: '0.1.0' });
    const httpTransport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:4391/mcp'));
    await httpClient.connect(httpTransport);
    const httpTools = await httpClient.listTools();
    assert(httpTools.tools.length === names.length);
    await httpClient.close();
    console.log('Streamable HTTP MCP check PASSED!');

    console.log('Phase 4 verify:mcp PASSED!');
  } finally {
    await client.close().catch(() => {});
    if (httpHandle) await httpHandle.close();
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
