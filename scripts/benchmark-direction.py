"""Run with blender -b --factory-startup --python-exit-code 1 -P scripts/benchmark-direction.py"""
import bpy, sys, time, json
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'packages/blender-worker'))
from helpers.direction import Clock, frame_subjects, audition
from introspect import describe_scene
out = root / '.tools/benchmarks'
out.mkdir(parents=True, exist_ok=True)
clock = Clock([dict(word=w, start=i, end=i+.5) for i,w in enumerate("Add two, add two.".split())])
assert clock.beats(entry="add two", exit=("add two",2)) == {"entry":1, "exit":49}
scene = bpy.context.scene
scene.render.engine = 'BLENDER_WORKBENCH'
cam = scene.camera
cube = bpy.data.objects["Cube"]
bpy.ops.object.text_add(location=(0,-1.1,0), rotation=(1.5708,0,0))
label = bpy.context.object
label.data.body = "x² + 2x"
label.data.align_x = "CENTER"
scene.display.shading.color_type = 'OBJECT'
cube.color = (.87,.8,.66,1)
label.color = (.015,.022,.06,1)
label.data.size = .035
start = time.monotonic()
for aspect in [(1920,1080),(1080,1920),(1080,1080)]:
    scene.render.resolution_x, scene.render.resolution_y = aspect
    frame_subjects(cam, [cube,label], (0,-1,0))
    desc = describe_scene(scene)
    assert all(o["visibility"]["in_frame"] == "full" for o in desc["objects"] if o["type"] in ["MESH","FONT"])
    assert next(o for o in desc["objects"] if o["type"]=="FONT")["review"].startswith("Enlarge")
label.data.size = .42
frame_subjects(cam,[cube,label],(0,-1,0))
desc = describe_scene(scene)
assert "review" not in next(o for o in desc["objects"] if o["type"]=="FONT")
audition(cam, [cube,label], out/'angles.png')
assert scene.camera == cam
(out/'direction.json').write_text(json.dumps(dict(seconds=time.monotonic()-start,scene=desc),indent=2))
print("Direction checks passed")
