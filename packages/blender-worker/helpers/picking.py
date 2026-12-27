"""Record projected boxes for opted-in entities, indexed by local Blender frame."""
import json
from pathlib import Path
from contextlib import contextmanager
import bpy
from mathutils import Vector


def _not_rendered(scene):
    """Objects in the scene that the render skips, by their own setting or their collection's."""
    shown, seen = set(), set()
    def walk(collection, visible):
        visible = visible and not collection.hide_render
        for obj in collection.objects:
            seen.add(obj)
            if visible and not obj.hide_render:
                shown.add(obj)
        for child in collection.children:
            walk(child, visible)
    walk(scene.collection, True)
    return seen - shown


@contextmanager
def _render_visibility(scene):
    """Rays hit whatever the viewport shows, so briefly hide what the render leaves out.

    Passing through such a hit instead would also miss a rendered face in the same place, which is
    exactly where a cutaway leaves its new surface.
    """
    changed = [obj for obj in _not_rendered(scene) if not obj.hide_viewport]
    try:
        for obj in changed:
            obj.hide_viewport = True
        if changed:
            bpy.context.view_layer.update()
        yield
    finally:
        for obj in changed:
            obj.hide_viewport = False
        if changed:
            bpy.context.view_layer.update()


def sample_mask(scene, width):
    """Rendered mesh first hits. Each row stores runs of [length, id, depth in mm]."""
    with _render_visibility(scene):
        return _sample_mask(scene, width)


def _sample_mask(scene, width):
    camera = scene.camera
    if camera.data.type not in ("PERSP", "ORTHO") or not 8 <= width <= 512:
        raise ValueError("Use perspective/orthographic and montage_mask_width 8..512")
    render = scene.render
    height = max(1, round(width * render.resolution_y * render.pixel_aspect_y /
                          (render.resolution_x * render.pixel_aspect_x)))
    if height * width > 524288:
        raise ValueError("Mask exceeds sample budget")
    graph = bpy.context.evaluated_depsgraph_get()
    matrix = camera.matrix_world.normalized()
    inv = matrix.inverted()
    corners = camera.data.view_frame(scene=scene)
    left, right = min(v.x for v in corners), max(v.x for v in corners)
    bottom, top = min(v.y for v in corners), max(v.y for v in corners)
    rows, bounds = [], {}
    for y in range(height):
        row = []
        for x in range(width):
            p = Vector((left+(right-left)*(x+.5)/width, top-(top-bottom)*(y+.5)/height, corners[0].z))
            v = p / -p.z if camera.data.type == "PERSP" else Vector((0,0,-1))
            origin = Vector((0,0,0)) if camera.data.type == "PERSP" else Vector((p.x,p.y,0))
            start = camera.data.clip_start
            ray = matrix.to_3x3() @ v
            hit, loc, _, _, obj, _ = scene.ray_cast(graph, matrix @ (origin + start*v),
                ray.normalized(), distance=(camera.data.clip_end-start)*ray.length)
            key = obj.get("montage_id", "") if hit else None
            depth = round(-1000*(inv @ loc).z) if hit else 0
            if key:
                box = bounds.setdefault(key, [key, 1, 1, 0, 0, depth/1000])
                box[1:] = [min(box[1],x/width), min(box[2],y/height),
                           max(box[3],(x+1)/width), max(box[4],(y+1)/height), min(box[5],depth/1000)]
            if row and row[-1][1:] == [key, depth]:
                row[-1][0] += 1
            else:
                row.append([1, key, depth])
        rows.append(row)
    return rows, list(bounds.values())

from introspect import _world_bbox_corners, _frustum_visibility


@contextmanager
def track(scene, directory):
    entities = [obj for obj in scene.objects if obj.get("montage_id")]
    if not entities:
        yield
        return
    out = Path(directory) / "picks.json"
    data = json.loads(out.read_text()) if out.exists() else {}
    masks = out.with_name("masks.json")
    frames = json.loads(masks.read_text()) if masks.exists() else {}
    width = int(scene.get("montage_mask_width", 0))
    errors = []
    def record(sc, *args):
        if width:
            try:
                frames[str(sc.frame_current)], visible = sample_mask(sc, width)
                data[str(sc.frame_current)] = sorted(visible, key=lambda b:b[-1])
            except Exception as exc:
                errors.append(exc)
            return
        boxes = []
        for obj in entities:
            if obj.hide_render:
                continue
            vis = _frustum_visibility(sc, sc.camera, _world_bbox_corners(obj))
            b = vis.get("ndc_bounds")
            if b and vis["in_frame"] in ("partial","full"):
                boxes.append([obj["montage_id"],b["min_x"],1-b["max_y"],b["max_x"],1-b["min_y"],b["min_z"]])
        data[str(sc.frame_current)] = sorted(boxes,key=lambda b:b[-1])
    yield
    # Animation render callbacks can see a stale viewport dependency graph.
    # Explicit evaluation also rebuilds missing tracks for resumed PNGs.
    original = scene.frame_current
    try:
        for frame in range(scene.frame_start, scene.frame_end + 1):
            scene.frame_set(frame)
            record(scene)
            if errors:
                raise errors[0]
    finally:
        scene.frame_set(original)
    if width:
        masks.write_text(json.dumps(frames, separators=(',',':')))
    out.write_text(json.dumps(data))
