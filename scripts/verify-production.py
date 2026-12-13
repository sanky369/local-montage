import bpy, sys, json, tempfile
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root/'packages/blender-worker'))
from helpers import story
scene = bpy.context.scene
cube = scene.objects['Cube']
with tempfile.TemporaryDirectory(dir=root/'.tools') as folder:
    shot = dict(id="demo", entities=[dict(id="hero", object="Cube", role="product", color="#3399ee", scale=1.5, offset=[2,0,0])],
                beats=[dict(sec=.5,action="Reveal")],camera=dict(subjects=["hero"], direction=[0,-1,.25], margin=.1))
    Path(folder,'story.json').write_text(json.dumps(dict(shots=[shot])))
    story.apply(folder,"demo","demo.py")
    assert cube.delta_location.x == 2 and cube.delta_scale.y==1.5
    assert scene.timeline_markers["Reveal"].frame==13 and cube["montage_id"]=="hero"
    print("Story overrides passed")

from helpers import production as p
pack = p.apply_pack(json.loads((root/'packs/ink.json').read_text()))
p.stagger([cube],1)
p.explode([cube],(0,0,0),16,24)
array = p.instances([(0,0,0),(3,0,0)],cube)
assert array.modifiers[0].node_group
assert p.rigid(cube).type=="ACTIVE"
scene.render.engine='CYCLES'
p.finish_layers(scene,[cube])
assert cube.pass_index==1
print("Motion, instances, physics and compositing passed")

from helpers import performance as perf
prop=perf.lathe("Spool",[(1,0),(.75,.2),(.75,1),(1,1.2)])
prop.shape_key_add(name="Basis")
prop.shape_key_add(name="JawOpen")
perf.speak(prop,[dict(word="motion",start=0,end=.5)],24,blink=None)
assert prop.data.shape_keys.animation_data.action
assert perf.bake_rigid(scene,1,6).is_baked
print("Procedural prop, facial timing and bake passed")
