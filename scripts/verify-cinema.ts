import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { generateToneWav, probeMedia } from '../packages/compositor/src/index.js';

const SLUG = '_verify_cinema_film';
const PROJECT_DIR = path.join(REPO_ROOT, 'projects', SLUG);

function parseJson(res: any) {
  const txt = (res.content || []).find((c: any) => c.type === 'text');
  assert(txt, 'Expected text block in MCP result');
  return JSON.parse(txt.text);
}

function writeHyperFramesHtml(dir: string, title: string, subtitle: string, accent: string) {
  const html = `<!doctype html>
<html lang="en" data-resolution="landscape">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=1920, height=1080" />
  <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 1920px;
      height: 1080px;
      background: #f5efe2;
      font-family: Georgia, serif;
      overflow: hidden;
    }
    #root {
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      border: 24px solid ${accent};
      padding: 80px;
      text-align: center;
    }
    h1 { font-size: 112px; color: #1a1816; margin-bottom: 24px; }
    p { font-size: 48px; color: #4a433b; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="1920" data-height="1080">
    <h1 class="clip" data-start="0" data-duration="2">${title}</h1>
    <p class="clip" data-start="0" data-duration="2">${subtitle}</p>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("h1", { opacity: 0.9 }, { opacity: 1, duration: 1 }, 0);
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
    tl.seek(0.5);
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
}

function buildShot1Source(pencilColorRgb: string) {
  return `import bpy
from helpers import lookdev, animation, textures
from assets.desk import build_desk_and_paper

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft")
lookdev.setup_studio_lighting((0, 0, 0.1), mood="warm_key")

desk, paper = build_desk_and_paper()
textures.apply_image_or_movie_texture(
    paper,
    "assets/textures/sketch.png",
    emissive=False,
    roughness=0.88,
)

# Bezier stroke curve on top of the paper
curve_data = bpy.data.curves.new("SketchStroke", type="CURVE")
curve_data.dimensions = "3D"
spline = curve_data.splines.new("BEZIER")
spline.bezier_points.add(2)
pts = [(-0.45, -0.15, 0.03), (0.0, 0.18, 0.03), (0.48, -0.08, 0.03)]
for i, pt in enumerate(pts):
    bp = spline.bezier_points[i]
    bp.co = pt
    bp.handle_left_type = "AUTO"
    bp.handle_right_type = "AUTO"

curve_obj = bpy.data.objects.new("SketchStroke", curve_data)
bpy.context.collection.objects.link(curve_obj)
curve_obj.data.materials.append(lookdev.make_procedural_material("clay_toy", color=(0.12, 0.12, 0.14, 1.0)))

# Floating 3D Pencil (objects only, no human hand)
bpy.ops.mesh.primitive_cylinder_add(radius=0.028, depth=0.75, location=(0, 0, 0.4))
pencil = bpy.context.active_object
pencil.name = "FloatingPencil"
pencil.rotation_euler = (0.35, 0.25, 0.0)
pencil.data.materials.append(lookdev.make_procedural_material("glossy_rubber", color=${pencilColorRgb}))

animation.animate_stroke_with_tool(curve_obj, pencil, start_f=1, end_f=72, bevel_depth=0.012, tool_tip_offset=(0, 0, 0.36))

cam = bpy.data.objects.new("DeskCam", bpy.data.cameras.new("DeskCam"))
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (0.0, -2.4, 1.75), (0.15, -1.9, 1.45), paper, 1, 72)
`;
}

async function main() {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });

  const mcpClient = new Client({ name: 'verify-cinema', version: '0.1.0' });
  const mcpEntry = path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [mcpEntry, '--stdio'], cwd: REPO_ROOT });

  const call = (name: string, args: Record<string, any>) =>
    mcpClient.callTool({ name, arguments: args }, { timeout: 600_000 });

  try {
    await mcpClient.connect(transport);

    // 1. Create cinema project
    parseJson(
      await call('project_create', { slug: SLUG, title: 'Coming Someday Cinema Verify', aspect: '16:9', fps: 24, defaultEngine: 'EEVEE_NEXT' }),
    );

    // 2. Render 2D HyperFrames textures -> sketch.png and poster.png via texture_render
    await call('shot_write', { slug: SLUG, relativePath: 'shots/tex_sketch/index.html', content: '<!-- placeholder -->', initHyperframes: true });
    writeHyperFramesHtml(path.join(PROJECT_DIR, 'shots', 'tex_sketch'), 'CHAPTER I', 'THE FLOATING PENCIL', '#d97706');

    await call('shot_write', { slug: SLUG, relativePath: 'shots/tex_poster/index.html', content: '<!-- placeholder -->', initHyperframes: true });
    writeHyperFramesHtml(path.join(PROJECT_DIR, 'shots', 'tex_poster'), 'MOON ON A STRING', 'COMING SOMEDAY', '#f59e0b');

    const sketchTex: any = await call('texture_render', { slug: SLUG, sourceDir: 'shots/tex_sketch', outputName: 'sketch.png', format: 'png', atSec: 0.5 });
    const posterTex: any = await call('texture_render', { slug: SLUG, sourceDir: 'shots/tex_poster', outputName: 'poster.png', format: 'png', atSec: 0.5 });
    assert(sketchTex.content.some((c: any) => c.type === 'image'), 'sketch texture_render must return inline PNG');
    assert(posterTex.content.some((c: any) => c.type === 'image'), 'poster texture_render must return inline PNG');

    // 3. Shared desk asset + Shot 1 (notebook + pencil) + Shot 2 (stylized figure + wet asphalt + volumetric lamp + billboard)
    await call('asset_import', {
      slug: SLUG,
      destRelativePath: 'assets/desk.py',
      content: `import bpy
from helpers import lookdev

def build_desk_and_paper():
    bpy.ops.mesh.primitive_plane_add(size=6.0, location=(0, 0, -0.02))
    desk = bpy.context.active_object
    desk.name = "WoodenDesk"
    desk.data.materials.append(lookdev.make_procedural_material("wood_desk"))

    bpy.ops.mesh.primitive_plane_add(size=1.4, location=(0, 0, 0.01))
    paper = bpy.context.active_object
    paper.name = "SketchPaper"
    paper.scale = (1.3, 0.9, 1.0)
    paper.data.materials.append(lookdev.make_procedural_material("matte_paper"))
    return desk, paper
`,
    });

    await call('shot_write', { slug: SLUG, relativePath: 'shots/s01_notebook.py', content: buildShot1Source('(0.95, 0.72, 0.08, 1.0)') });

    await call('shot_write', {
      slug: SLUG,
      relativePath: 'shots/s02_busstop.py',
      content: `import bpy
from helpers import lookdev, animation, textures

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft", bloom=True, bloom_threshold=0.9, bloom_strength=0.28)
lookdev.add_world_atmosphere(scene, density=0.014, bg_color=(0.008, 0.012, 0.024))
lookdev.add_wet_asphalt_floor(size=30.0, puddle_scale=3.2)

# Stylized geometric figure (cone cloak + sphere head + glossy yellow boots)
bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=0.32, radius2=0.08, depth=1.1, location=(0, 0, 0.65))
cloak = bpy.context.active_object
cloak.name = "HoodedCloak"
cloak.data.materials.append(lookdev.make_procedural_material("clay_toy", color=(0.14, 0.18, 0.28, 1.0)))

bpy.ops.mesh.primitive_uv_sphere_add(radius=0.18, location=(0, 0, 1.28))
head = bpy.context.active_object
head.name = "FigureHead"
head.data.materials.append(lookdev.make_procedural_material("clay_toy", color=(0.88, 0.84, 0.78, 1.0)))

for side, bx in [("BootL", -0.11), ("BootR", 0.11)]:
    bpy.ops.mesh.primitive_cube_add(size=0.14, location=(bx, -0.04, 0.07))
    boot = bpy.context.active_object
    boot.name = side
    boot.scale = (0.8, 1.4, 0.9)
    boot.data.materials.append(lookdev.make_procedural_material("glossy_rubber", color=(0.98, 0.76, 0.08, 1.0)))

# Emissive billboard textured with HyperFrames poster.png
bpy.ops.mesh.primitive_plane_add(size=1.8, location=(1.8, 1.2, 1.35))
board = bpy.context.active_object
board.name = "PosterBillboard"
board.rotation_euler = (1.5708, 0.0, -0.45)
board.scale = (1.6, 0.9, 1.0)
textures.apply_image_or_movie_texture(board, "assets/textures/poster.png", emissive=True, emissive_strength=2.2)

# Warm streetlamp overhead spotlight
ldata = bpy.data.lights.new("StreetLamp", type="SPOT")
ldata.energy = 850.0
ldata.color = (1.0, 0.76, 0.42)
ldata.spot_size = 1.05
ldata.spot_blend = 0.45
lamp = bpy.data.objects.new("StreetLamp", ldata)
bpy.context.collection.objects.link(lamp)
lamp.location = (-0.8, -0.6, 3.6)
animation.look_at_target(lamp, (0.0, 0.0, 0.4))

cam = bpy.data.objects.new("BusCam", bpy.data.cameras.new("BusCam"))
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (-2.6, -4.2, 1.35), (-1.8, -3.5, 1.25), (0.4, 0.3, 1.0), 1, 72)
`,
    });

    // 4. Inspect draft stills via blender_still before cutting
    const still1: any = await call('blender_still', { slug: SLUG, shotPath: 'shots/s01_notebook.py', frames: [36], quality: 'draft' });
    if (still1.isError) throw new Error(`still1 failed: ${JSON.stringify(still1.content)}`);
    const still2: any = await call('blender_still', { slug: SLUG, shotPath: 'shots/s02_busstop.py', frames: [36], quality: 'draft' });
    if (still2.isError) throw new Error(`still2 failed: ${JSON.stringify(still2.content)}`);
    assert(still1.content.some((c: any) => c.type === 'image'));
    assert(still2.content.some((c: any) => c.type === 'image'));
    console.log('Draft stills verified for both cinema shots.');

    // 5. Generate cached audio cue + write 6-second timeline -> Cut #1
    await generateToneWav(path.join(PROJECT_DIR, 'assets', 'sfx', 'score_bed.wav'), 6.0, 174);

    await call('timeline_write', {
      slug: SLUG,
      timeline: {
        tracks: {
          video: [
            { id: 's01_notebook', type: 'blender', sourcePath: 'shots/s01_notebook.py', startSec: 0, durationSec: 3.0, engine: 'EEVEE_NEXT' },
            { id: 's02_busstop', type: 'blender', sourcePath: 'shots/s02_busstop.py', startSec: 3.0, durationSec: 3.0, engine: 'EEVEE_NEXT' },
          ],
          overlays: [],
          audio: [
            { id: 'score_bed', type: 'music', filePath: 'assets/sfx/score_bed.wav', startSec: 0, durationSec: 6.0, volumeDb: -9, fadeInSec: 0.2, fadeOutSec: 0.4 },
          ],
        },
      },
    });

    const cut1 = parseJson(await call('cut', { slug: SLUG, mode: 'draft', message: 'cinema cut 1' }));
    assert.equal(cut1.ok, true);
    const probe1 = await probeMedia(cut1.mp4Path);
    console.log('Cinema Cut 1 probe:', { width: probe1.width, height: probe1.height, durationSec: probe1.durationSec, hasAudio: probe1.hasAudio });
    assert.equal(probe1.width, 1920);
    assert.equal(probe1.height, 1080);
    assert(probe1.durationSec >= 5.8, `Expected ~6s film, got ${probe1.durationSec}`);
    assert(probe1.hasAudio);

    // 6. Edit ONLY s01_notebook.py (change pencil color) -> re-run cut -> assert s02_busstop is a CACHE HIT!
    await call('shot_write', { slug: SLUG, relativePath: 'shots/s01_notebook.py', content: buildShot1Source('(0.92, 0.22, 0.16, 1.0)') });

    const cut2 = parseJson(await call('cut', { slug: SLUG, mode: 'draft', message: 'cinema cut 2: red pencil' }));
    console.log('Cinema Cut 2 rendered:', cut2.renderedShots, 'cached:', cut2.cachedShots, 'timings:', cut2.stage_timings_ms);
    assert(cut2.renderedShots.includes('s01_notebook'), 's01_notebook must re-render');
    assert(cut2.cachedShots.includes('s02_busstop'), 's02_busstop MUST be a cache hit!');
    assert.equal(cut2.stage_timings_ms.shot_s02_busstop_ms, 0);

    console.log('Phase 6 verify:cinema PASSED!');
  } finally {
    await mcpClient.close().catch(() => {});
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
