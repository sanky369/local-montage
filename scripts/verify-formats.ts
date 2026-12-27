import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { REPO_ROOT } from '@local-montage/shared';
import { runCut, sharedBlenderClient, probeMedia } from '../packages/compositor/src/index.js';

const root = fs.mkdtempSync(path.join(REPO_ROOT, '.tools', 'formats-'));
console.log('Reference sheets and drafts:', root);
const gsap = path.join(REPO_ROOT, 'node_modules/hyperframes/dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js');
const blender = `import bpy
from helpers.staging import event, assembly, orbit_detail
s=bpy.context.scene
s['montage_mask_width']=64
bpy.ops.object.camera_add()
s.camera=bpy.context.object
start=event(MONTAGE_PARAMS,'spread')
orbit_detail(s.camera,(0,0,0),1,24,8,6,.6)
parts=[]
for i,color in enumerate([(0.05,.2,.7,1),(.95,.4,.04,1),(.05,.2,.7,1)]):
    bpy.ops.mesh.primitive_cylinder_add(radius=.55,depth=.2,location=(0,0,(i-1)*.22))
    obj=bpy.context.object
    m=bpy.data.materials.new("metal")
    m.use_nodes=True
    m.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value=color
    m.diffuse_color=color
    obj.data.materials.append(m)
    parts.append(obj)
parts[1]["montage_id"]="core"
assembly(parts,(0,0,1),.56,start,22)
# Slide an opaque plate away to reveal the tracked core.
bpy.ops.mesh.primitive_cube_add(location=(0,-1.2,.4),scale=(1,.05,1))
plate=bpy.context.object
plate.keyframe_insert('location', frame=1)
plate.location.x=-4
plate.keyframe_insert('location', frame=10)
bpy.ops.object.light_add(type='AREA', location=(1,-2,4))
bpy.context.object.data.energy=500
`;
const manim = `from manim import *
import json,os
class Sum(Scene):
    def construct(self):
        self.camera.background_color="#112346"
        reveal=json.loads(os.environ["MONTAGE_EVENTS"])[0]["sec"]
        a=Text("2 + 3",font_size=124)
        b=Text("5",font_size=150,color=TEAL)
        self.add(a)
        self.wait(reveal)
        self.play(Transform(a,b),run_time=.4)
        self.wait(.25)
`;
try {
  for (const vertical of [false, true]) {
    const width = vertical ? 360 : 640,
      height = vertical ? 640 : 360;
    for (const type of ['hyperframes', 'blender', 'manim']) {
      if (process.argv[2] && process.argv[2] !== type) continue;
      const slug = type + (vertical ? '_tall' : '_wide');
      const dir = path.join(root, slug);
      fs.mkdirSync(dir);
      const put = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), body);
      const project = { slug, title: slug, width, height, fps: 24, aspect: vertical ? '9:16' : '16:9' };
      put('project.json', JSON.stringify(project));
      const sourcePath = type === 'hyperframes' ? 'card' : 'scene.py';
      const overlays =
        type === 'blender'
          ? [
              {
                id: 'label',
                type: 'hyperframes',
                sourcePath: 'card',
                startSec: 0,
                durationSec: 1,
                follow: { shot: 'demo', entity: 'core', mask: true },
              },
            ]
          : [];
      put(
        'timeline.json',
        JSON.stringify({
          project,
          tracks: { video: [{ type, id: 'demo', sourcePath, durationSec: 1, samples: 8 }], overlays },
          script: {
            lines: [],
            bindings: [{ track: 'event', id: 'spread', anchor: { kind: 'shot', shot: 'demo' }, offsetFrames: 6 }],
          },
        }),
      );
      if (type !== 'hyperframes') put('scene.py', type === 'blender' ? blender : manim);
      if (type !== 'manim') {
        fs.mkdirSync(path.join(dir, 'card'));
        fs.copyFileSync(gsap, path.join(dir, 'card/gsap.min.js'));
        fs.copyFileSync(path.join(REPO_ROOT, 'packs/motion.js'), path.join(dir, 'card/motion.js'));
        const label = type === 'blender';
        put(
          'card/index.html',
          `<!doctype html><html><head><meta charset="utf-8"><script src="./gsap.min.js"></script><script src="./motion.js"></script>
<style>*{margin:0;box-sizing:border-box}body,#root{width:${width}px;height:${height}px;background:${label ? 'transparent' : '#112346'};overflow:hidden}
#root{display:flex;gap:22px;justify-content:center;align-items:center;flex-direction:${vertical ? 'column' : 'row'};font:700 30px Arial;color:white}
#title{background:#163953;border-radius:12px;padding:10px 14px;${label ? 'position:absolute;top:0;left:0' : ''}}
#bars{display:flex;align-items:end;gap:12px}i{background:#54e3c2;width:35px;height:140px;border-radius:7px 7px 0 0}</style></head>
<body><div id="root" data-composition-id="main" data-width="${width}" data-height="${height}" data-start="0" data-duration="1">
<div id="title" data-entity="title">${label ? 'Core' : 'Double twice'}</div>${label ? '' : '<div id="bars"><i></i><i></i><i></i></div>'}</div>
<script>const tl=gsap.timeline({paused:true});const m=MontageMotion(tl);
${label ? "if(!window.MONTAGE.masks[23])throw Error('Missing mask');m.follow('#title',108,22)" : "m.enter('#title',0);m.bars('i',[1,2,4],4,m.at('spread'))"}
tl.set({}, {}, 1);window.__timelines={main:tl};</script></body></html>`,
        );
      }
      const cut = await runCut({ projectDir: dir, commit: false });
      const probe = await probeMedia(cut.mp4Path);
      if (type === 'blender') {
        const masks = JSON.parse(fs.readFileSync(path.join(path.dirname(cut.mp4Path), 'masks-0.json'), 'utf8'));
        assert.equal(Object.keys(masks).length, 24);
        assert(!masks[1].flat().some((run: any) => run[1] === 'core'));
        assert(masks[24].flat().some((run: any) => run[1] === 'core' && run[2] > 0));
      }
      assert.equal(probe.width, width);
      assert.equal(probe.height, height);
      assert(cut.review && 'sheets' in cut.review);
      console.log(slug, cut.review.sheets[0], cut.review.findingCount);
    }
  }
} finally {
  await sharedBlenderClient.shutdown();
}
