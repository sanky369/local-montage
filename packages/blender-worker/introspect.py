import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector


def _world_bbox_corners(obj: bpy.types.Object) -> list[Vector]:
    if obj.bound_box and len(obj.bound_box) == 8:
        return [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
    return [obj.matrix_world.translation.copy()]


def _frustum_visibility(scene: bpy.types.Scene, cam: bpy.types.Object | None, corners: list[Vector]) -> dict:
    if cam is None:
        return {
            "in_frame": "no_camera",
            "ndc_bounds": None,
            "clipped_edges": [],
        }

    ndc_pts = [world_to_camera_view(scene, cam, c) for c in corners]
    xs = [p.x for p in ndc_pts]
    ys = [p.y for p in ndc_pts]
    zs = [p.z for p in ndc_pts]

    clip_start = cam.data.clip_start if cam.data else 0.1
    clip_end = cam.data.clip_end if cam.data else 1000.0

    all_behind = all(z <= 0.0 for z in zs)
    if all_behind:
        return {
            "in_frame": "behind_camera",
            "ndc_bounds": {
                "min_x": round(min(xs), 4),
                "max_x": round(max(xs), 4),
                "min_y": round(min(ys), 4),
                "max_y": round(max(ys), 4),
                "min_z": round(min(zs), 4),
                "max_z": round(max(zs), 4),
            },
            "clipped_edges": ["behind"],
        }

    in_pts = [
        p
        for p in ndc_pts
        if 0.0 <= p.x <= 1.0 and 0.0 <= p.y <= 1.0 and clip_start <= p.z <= clip_end
    ]

    clipped_edges: list[str] = []
    if min(xs) < 0.0:
        clipped_edges.append("left")
    if max(xs) > 1.0:
        clipped_edges.append("right")
    if min(ys) < 0.0:
        clipped_edges.append("bottom")
    if max(ys) > 1.0:
        clipped_edges.append("top")
    if min(zs) < clip_start:
        clipped_edges.append("near")
    if max(zs) > clip_end:
        clipped_edges.append("far")

    if len(in_pts) == len(ndc_pts):
        status = "full"
    elif len(in_pts) > 0 or (
        min(xs) <= 1.0 and max(xs) >= 0.0 and min(ys) <= 1.0 and max(ys) >= 0.0 and max(zs) > clip_start
    ):
        status = "partial"
    else:
        status = "outside"

    return {
        "in_frame": status,
        "ndc_bounds": {
            "min_x": round(min(xs), 4),
            "max_x": round(max(xs), 4),
            "min_y": round(min(ys), 4),
            "max_y": round(max(ys), 4),
            "min_z": round(min(zs), 4),
            "max_z": round(max(zs), 4),
        },
        "clipped_edges": clipped_edges,
    }


def describe_scene(scene: bpy.types.Scene) -> dict:
    cam = scene.camera
    cam_info = None
    if cam is not None and cam.type == "CAMERA":
        cam_data = cam.data
        cam_info = {
            "name": cam.name,
            "location": [round(v, 4) for v in cam.matrix_world.translation],
            "rotation_euler": [round(v, 4) for v in cam.rotation_euler],
            "lens_mm": round(cam_data.lens, 2),
            "sensor_width_mm": round(cam_data.sensor_width, 2),
            "clip_start": round(cam_data.clip_start, 4),
            "clip_end": round(cam_data.clip_end, 2),
            "dof": {
                "use_dof": bool(cam_data.dof.use_dof),
                "focus_distance": round(cam_data.dof.focus_distance, 3),
                "aperture_fstop": round(cam_data.dof.aperture_fstop, 2),
            },
        }

    objects_info = []
    lights_info = []

    for obj in scene.objects:
        corners = _world_bbox_corners(obj)
        min_v = [round(min(c[i] for c in corners), 4) for i in range(3)]
        max_v = [round(max(c[i] for c in corners), 4) for i in range(3)]
        center_v = [round((min_v[i] + max_v[i]) * 0.5, 4) for i in range(3)]
        dims_v = [round(max_v[i] - min_v[i], 4) for i in range(3)]

        materials = []
        if hasattr(obj.data, "materials") and obj.data.materials:
            materials = [m.name for m in obj.data.materials if m is not None]

        vis = _frustum_visibility(scene, cam, corners) if obj != cam else {
            "in_frame": "self_camera",
            "ndc_bounds": None,
            "clipped_edges": [],
        }

        entry = {
            "name": obj.name,
            "type": obj.type,
            "entity": obj.get("montage_id"),
            "visible_render": not obj.hide_render,
            "location": [round(v, 4) for v in obj.matrix_world.translation],
            "rotation_euler": [round(v, 4) for v in obj.rotation_euler],
            "scale": [round(v, 4) for v in obj.scale],
            "bbox": {
                "min": min_v,
                "max": max_v,
                "center": center_v,
                "dimensions": dims_v,
            },
            "materials": materials,
            "visibility": vis,
        }
        bounds = vis.get("ndc_bounds")
        if bounds and obj.type == "FONT" and not obj.hide_render:
            lines = max(1, len(obj.data.body.splitlines()))
            height = (bounds["max_y"] - bounds["min_y"]) * scene.render.resolution_y / lines
            entry["estimated_line_px"] = round(height, 1)
            if vis["in_frame"] != "full":
                entry["review"] = "Reframe clipped text"
            elif height < scene.render.resolution_y / 36:
                entry["review"] = "Enlarge text or move the camera closer"
        objects_info.append(entry)

        if obj.type == "LIGHT" and obj.data is not None:
            lights_info.append({
                "name": obj.name,
                "light_type": obj.data.type,
                "energy": round(obj.data.energy, 3),
                "color": [round(c, 4) for c in obj.data.color],
                "location": [round(v, 4) for v in obj.matrix_world.translation],
            })

    world_info = {"name": None, "background_strength": 0.0, "background_color": [0.0, 0.0, 0.0]}
    if scene.world is not None:
        world_info["name"] = scene.world.name
        if scene.world.use_nodes and scene.world.node_tree:
            bg = next((n for n in scene.world.node_tree.nodes if n.type == "BACKGROUND"), None)
            if bg is not None:
                world_info["background_strength"] = round(float(bg.inputs["Strength"].default_value), 4)
                col = bg.inputs["Color"].default_value
                world_info["background_color"] = [round(float(col[i]), 4) for i in range(3)]
        else:
            world_info["background_color"] = [round(float(c), 4) for c in scene.world.color]

    return {
        "frame_start": scene.frame_start,
        "frame_end": scene.frame_end,
        "frame_current": scene.frame_current,
        "fps": scene.render.fps,
        "engine": scene.render.engine,
        "resolution": [scene.render.resolution_x, scene.render.resolution_y],
        "camera": cam_info,
        "world": world_info,
        "lights": lights_info,
        "objects": objects_info,
    }
