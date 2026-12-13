"""Record projected boxes for opted-in entities, indexed by local Blender frame."""
import json
from pathlib import Path
from contextlib import contextmanager
import bpy
from introspect import _world_bbox_corners, _frustum_visibility


@contextmanager
def track(scene, directory):
    entities = [obj for obj in scene.objects if obj.get("montage_id")]
    if not entities:
        yield
        return
    out = Path(directory) / "picks.json"
    data = json.loads(out.read_text()) if out.exists() else {}
    def record(sc, *args):
        boxes = []
        for obj in entities:
            if obj.hide_render:
                continue
            vis = _frustum_visibility(sc, sc.camera, _world_bbox_corners(obj))
            b = vis.get("ndc_bounds")
            if b and vis["in_frame"] in ("partial","full"):
                boxes.append([obj["montage_id"],b["min_x"],1-b["max_y"],b["max_x"],1-b["min_y"],b["min_z"]])
        data[str(sc.frame_current)] = sorted(boxes,key=lambda b:b[-1])
    bpy.app.handlers.render_pre.append(record)
    try:
        yield
    finally:
        bpy.app.handlers.render_pre.remove(record)
        out.write_text(json.dumps(data))
