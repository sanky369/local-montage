import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../packages/shared/src/env.js';
import { TimelineSchema } from '../packages/shared/src/schemas.js';
import {
  BlenderClient,
  ensureProjectGitRepo,
  generateToneWav,
  hfInit,
  probeMedia,
  runCut,
  versionLog,
} from '../packages/compositor/src/index.js';

const PROJECT_DIR = path.join(REPO_ROOT, '.tools', 'verify_compositor_project');

function writeHeroShot(colorName: string) {
  fs.mkdirSync(path.join(PROJECT_DIR, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(PROJECT_DIR, 'shots'), { recursive: true });

  fs.writeFileSync(
    path.join(PROJECT_DIR, 'assets', 'props.py'),
    `import bpy
from helpers import lookdev

def build_hero_prism(name="HeroPrism"):
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2, radius=0.7, location=(0, 0, 0.7))
    obj = bpy.context.active_object
    obj.name = name
    color = (0.95, 0.45, 0.12, 1.0) if "${colorName}" == "orange" else (0.15, 0.65, 0.98, 1.0)
    obj.data.materials.append(lookdev.make_procedural_material("glossy_rubber", color=color))
    return obj
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(PROJECT_DIR, 'shots', 's01_hero.py'),
    `import bpy
from helpers import lookdev, animation
from assets.props import build_hero_prism

scene = bpy.context.scene
lookdev.setup_cinematic_render(scene, engine="CYCLES", quality="draft", samples=12)
lookdev.setup_studio_lighting((0, 0, 0.7), mood="warm_key")
lookdev.add_wet_asphalt_floor(size=16.0)

hero = build_hero_prism()
animation.ease_in_out(hero, "rotation_euler", [(1, (0, 0, 0)), (72, (0, 0, 1.5))])

cam_data = bpy.data.cameras.new("Cam")
cam = bpy.data.objects.new("Cam", cam_data)
bpy.context.collection.objects.link(cam)
scene.camera = cam
animation.smooth_camera_dolly(cam, (2.8, -2.8, 1.5), (2.2, -2.2, 1.2), hero, 1, 72)
`,
    'utf8',
  );
}

function writeTitleOverlay(dir: string, titleText: string) {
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
      background: transparent !important;
      overflow: hidden;
      font-family: system-ui, -apple-system, sans-serif;
    }
    #root {
      width: 100%;
      height: 100%;
      position: relative;
      background: transparent;
    }
    #title-wrap {
      position: absolute;
      left: 120px;
      bottom: 120px;
      padding: 24px 40px;
      border-radius: 16px;
      background: rgba(12, 14, 22, 0.84);
      border: 2px solid rgba(255, 255, 255, 0.35);
      color: #ffffff;
      font-size: 64px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="3" data-width="1920" data-height="1080">
    <div id="title-wrap" class="clip" data-start="0" data-duration="3" data-track-index="0">${titleText}</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("#title-wrap", { opacity: 0, y: 28 }, { opacity: 1, y: 0, duration: 0.6, ease: "power3.out" }, 0);
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
    tl.seek(0);
  </script>
</body>
</html>
`;
  fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
}

async function main() {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  ensureProjectGitRepo(PROJECT_DIR);

  const blender = new BlenderClient('http://127.0.0.1:4393');

  try {
    writeHeroShot('orange');

    const titleDir = path.join(PROJECT_DIR, 'shots', 's02_title');
    await hfInit(titleDir, { resolution: '1080p' });
    writeTitleOverlay(titleDir, 'LOCAL MONTAGE V1');

    const wavPath = path.join(PROJECT_DIR, 'assets', 'tone.wav');
    await generateToneWav(wavPath, 3.0, 220);

    const timeline = TimelineSchema.parse({
      version: 1,
      project: {
        slug: 'verify-compositor',
        title: 'Verify Compositor',
        width: 1920,
        height: 1080,
        fps: 24,
        aspect: '16:9',
        audioSampleRate: 48000,
        defaultEngine: 'CYCLES',
      },
      textures: [],
      tracks: {
        video: [
          {
            id: 's01_hero',
            type: 'blender',
            sourcePath: 'shots/s01_hero.py',
            startSec: 0,
            durationSec: 3.0,
            engine: 'CYCLES',
            samples: 8,
          },
        ],
        overlays: [
          {
            id: 's02_title',
            type: 'hyperframes',
            sourcePath: 'shots/s02_title',
            startSec: 0,
            durationSec: 3.0,
            transparent: true,
          },
        ],
        audio: [
          {
            id: 'bg_tone',
            type: 'music',
            filePath: 'assets/tone.wav',
            startSec: 0,
            durationSec: 3.0,
            volumeDb: -6,
            fadeInSec: 0.1,
            fadeOutSec: 0.2,
          },
        ],
      },
      cues: [],
    });
    fs.writeFileSync(path.join(PROJECT_DIR, 'timeline.json'), JSON.stringify(timeline, null, 2), 'utf8');

    console.log('--- Cut #1 (cold render) ---');
    const cut1 = await runCut({
      projectDir: PROJECT_DIR,
      mode: 'draft',
      message: 'cut 1: initial hero + title',
      blenderClient: blender,
    });
    const probe1 = await probeMedia(cut1.mp4Path);
    console.log('Cut 1 probe:', probe1, 'rendered:', cut1.renderedShots, 'cached:', cut1.cachedShots);
    assert.equal(probe1.width, 640);
    assert.equal(probe1.height, 360);
    assert.equal(cut1.manifest?.width, probe1.width);
    assert.equal(cut1.manifest?.height, probe1.height);
    assert(cut1.review && 'reportPath' in cut1.review, JSON.stringify(cut1.review));
    assert(fs.existsSync(cut1.review.sheets[0]));
    assert.equal(JSON.parse(fs.readFileSync(cut1.review.reportPath, 'utf8')).decodedFrames, 72);
    assert(probe1.durationSec >= 2.8, `Expected >=2.8s, got ${probe1.durationSec}`);
    assert(probe1.hasAudio, 'Expected audio track in compiled MP4');
    assert(cut1.renderedShots.includes('s01_hero'));
    assert(cut1.renderedShots.includes('s02_title'));

    console.log('--- Cut #2 (modify ONLY s02_title -> s01_hero MUST be cache hit) ---');
    writeTitleOverlay(titleDir, 'UPDATED TITLE CARD');
    const cut2 = await runCut({
      projectDir: PROJECT_DIR,
      mode: 'draft',
      message: 'cut 2: updated title only',
      blenderClient: blender,
    });
    console.log('Cut 2 rendered:', cut2.renderedShots, 'cached:', cut2.cachedShots, 'timings:', cut2.stageTimingsMs);
    assert(cut2.cachedShots.includes('s01_hero'), 's01_hero MUST be a cache hit!');
    assert.equal(cut2.stageTimingsMs.shot_s01_hero_ms, 0);
    assert(cut2.renderedShots.includes('s02_title'), 's02_title MUST re-render!');

    console.log('--- Cut #3 (modify shared assets/props.py -> AST scanner invalidates s01_hero) ---');
    writeHeroShot('blue');
    const cut3 = await runCut({
      projectDir: PROJECT_DIR,
      mode: 'draft',
      message: 'cut 3: blue hero via shared assets/props.py',
      blenderClient: blender,
    });
    console.log('Cut 3 rendered:', cut3.renderedShots, 'cached:', cut3.cachedShots);
    assert(cut3.renderedShots.includes('s01_hero'), 's01_hero MUST re-render when assets/props.py changes!');
    assert(cut3.cachedShots.includes('s02_title'), 's02_title MUST remain cached!');

    const vlog = versionLog(PROJECT_DIR);
    console.log('Git commits:', vlog.cuts.map((c) => `${c.hash} (${c.message})`));
    assert(vlog.cuts.length >= 4, 'Expected init + 3 cut commits');

    console.log('Phase 3 verify:compositor PASSED!');
  } finally {
    await blender.shutdown();
    try {
      fs.rmSync(PROJECT_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore Windows EBUSY on temp cleanup
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
