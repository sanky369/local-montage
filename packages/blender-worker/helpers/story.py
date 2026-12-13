"""Apply named shot overrides without rewriting shot source."""
from pathlib import Path
import json
import bpy
from .direction import frame_subjects


def apply(project, shot_id, filename):
    path = Path(project) / 'story.json'
    if not path.exists():
        return
    shots = json.loads(path.read_text(encoding="utf8"))["shots"]
    shot = next((s for s in shots if s['id'] == shot_id), None)
    if not shot:
        options = [s for s in shots if (Path(project) / s["takes"][s.get("take",0)]).resolve() == Path(filename).resolve()]
        if len(options) != 1:
            return
        shot = options[0]
    scene = bpy.context.scene
    objects = {}
    for e in shot.get("entities", []):
        obj = scene.objects[e["object"]]
        objects[e["id"]] = obj
        obj["montage_id"] = e["id"]
        obj["montage_role"] = e["role"]
        obj.hide_render |= e.get("hidden",False)
        obj.delta_scale *= e.get("scale",1)
        for i, amount in enumerate(e.get("offset",[0,0,0])):
            obj.delta_location[i] += amount
        if e.get("color"):
            rgb = tuple((int(e["color"][i:i+2],16)/255)**2.2 for i in (1,3,5)) + (1,)
            mat = bpy.data.materials.new(e["id"])
            mat.diffuse_color = rgb
            mat.use_nodes = True
            mat.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value = rgb
            if not obj.material_slots:
                obj.data.materials.append(mat)
            for slot in obj.material_slots:
                slot.link = 'OBJECT'
                slot.material = mat
    for e in shot.get("entities", []):
        if e.get("parent"):
            obj = objects[e["id"]]
            obj.parent = objects[e["parent"]]
            obj.matrix_parent_inverse = obj.parent.matrix_world.inverted()
    camera = shot.get("camera")
    if camera:
        frame_subjects(scene.camera,[objects[x] for x in camera["subjects"]], camera["direction"], camera["margin"])
    for beat in shot.get("beats",[]):
        scene.timeline_markers.new(beat["action"], frame=1+round(scene.render.fps*beat["sec"]))
    bpy.context.view_layer.update()
