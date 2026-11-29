import math
import bpy
from mathutils import Vector


def _iter_action_fcurves(action: bpy.types.Action):
    """Yield FCurves across both Blender 5.x layered/slotted actions and Blender 4.x actions."""
    if action is None:
        return
    if hasattr(action, "fcurves") and action.fcurves:
        for fc in action.fcurves:
            yield fc
        return
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                if hasattr(strip, "channelbag"):
                    for slot in action.slots:
                        cb = strip.channelbag(slot)
                        if cb is not None and hasattr(cb, "fcurves"):
                            for fc in cb.fcurves:
                                yield fc


def _set_curve_interpolation(target, data_path: str, interpolation: str = "BEZIER") -> None:
    anim = getattr(target, "animation_data", None)
    if anim is None or anim.action is None:
        return
    for fc in _iter_action_fcurves(anim.action):
        if fc.data_path == data_path:
            for kp in fc.keyframe_points:
                kp.interpolation = interpolation
                if interpolation == "BEZIER":
                    kp.handle_left_type = "AUTO_CLAMPED"
                    kp.handle_right_type = "AUTO_CLAMPED"


def ease_in_out(
    target,
    data_path: str,
    keyframes: list[tuple[int, float | tuple | list]],
) -> None:
    """Insert keyframes on target.data_path with smooth AUTO_CLAMPED Bezier easing."""
    for frame, val in keyframes:
        setattr(target, data_path, val)
        target.keyframe_insert(data_path=data_path, frame=int(frame))
    _set_curve_interpolation(target, data_path, "BEZIER")


def spring_pop_in(
    obj: bpy.types.Object,
    start_frame: int,
    duration_frames: int = 12,
    overshoot: float = 1.15,
    final_scale: tuple[float, float, float] = (1.0, 1.0, 1.0),
) -> None:
    """Pop an object from 0 to final_scale with a snappy overshoot."""
    f0 = int(start_frame)
    f_peak = f0 + max(2, int(round(duration_frames * 0.65)))
    f_end = f0 + max(4, int(duration_frames))
    fx, fy, fz = final_scale

    ease_in_out(
        obj,
        "scale",
        [
            (max(1, f0 - 1), (0.001, 0.001, 0.001)),
            (f_peak, (fx * overshoot, fy * overshoot, fz * overshoot)),
            (f_end, (fx, fy, fz)),
        ],
    )


def look_at_target(
    obj: bpy.types.Object,
    target: bpy.types.Object | tuple[float, float, float],
    frame_start: int | None = None,
    frame_end: int | None = None,
) -> None:
    """Aim obj (-Z with Y up for cameras/lights, +Y with Z up for meshes) cleanly without roll or stale matrices."""
    if bpy.context.view_layer is not None:
        bpy.context.view_layer.update()

    if isinstance(target, bpy.types.Object):
        target_pos = target.matrix_world.translation.copy()
    else:
        target_pos = Vector(target)

    direction = target_pos - obj.matrix_world.translation
    if direction.length < 1e-6:
        return

    if obj.type in ("CAMERA", "LIGHT"):
        world_quat = direction.to_track_quat("-Z", "Y")
    else:
        world_quat = direction.to_track_quat("Y", "Z")

    if obj.parent is not None:
        parent_rot = obj.parent.matrix_world.to_3x3().normalized().to_quaternion()
        local_quat = parent_rot.inverted() @ world_quat
    else:
        local_quat = world_quat

    rot = local_quat.to_euler(obj.rotation_mode if obj.rotation_mode in ("XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX") else "XYZ")

    if frame_start is not None and frame_end is not None:
        start_rot = obj.rotation_euler.copy()
        obj.rotation_euler = start_rot
        obj.keyframe_insert(data_path="rotation_euler", frame=int(frame_start))
        obj.rotation_euler = rot
        obj.keyframe_insert(data_path="rotation_euler", frame=int(frame_end))
        _set_curve_interpolation(obj, "rotation_euler", "BEZIER")
    else:
        obj.rotation_euler = rot


def smooth_camera_dolly(
    cam: bpy.types.Object,
    start_pos: tuple[float, float, float],
    end_pos: tuple[float, float, float],
    target: bpy.types.Object | tuple[float, float, float],
    start_f: int,
    end_f: int,
) -> bpy.types.Object:
    """Animate camera smoothly from start_pos to end_pos while tracking target."""
    ease_in_out(cam, "location", [(start_f, start_pos), (end_f, end_pos)])

    if isinstance(target, bpy.types.Object):
        target_obj = target
    else:
        target_obj = bpy.data.objects.new(f"{cam.name}_Target", None)
        target_obj.location = target
        bpy.context.collection.objects.link(target_obj)

    con = cam.constraints.new(type="TRACK_TO")
    con.target = target_obj
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"
    return target_obj


def subtle_handheld(
    cam: bpy.types.Object,
    amp: float = 0.012,
    freq: float = 1.5,
    start_f: int = 1,
    end_f: int = 120,
    step: int = 4,
) -> None:
    """Add organic low-amplitude handheld micro-drift on camera delta_location using scene FPS."""
    fps = float(getattr(bpy.context.scene.render, "fps", 24) or 24)
    for f in range(int(start_f), int(end_f) + 1, max(1, int(step))):
        t = (f - start_f) / fps
        dx = amp * math.sin(t * freq * 2.1)
        dy = amp * 0.6 * math.cos(t * freq * 1.7 + 0.8)
        dz = amp * 0.8 * math.sin(t * freq * 2.9 + 1.4)
        cam.delta_location = (dx, dy, dz)
        cam.keyframe_insert(data_path="delta_location", frame=f)
    _set_curve_interpolation(cam, "delta_location", "BEZIER")


def animate_stroke_with_tool(
    curve_obj: bpy.types.Object,
    tool_obj: bpy.types.Object,
    start_f: int,
    end_f: int,
    bevel_depth: float = 0.008,
    tool_tip_offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    """Reveal a 3D Bezier curve stroke by arc-length while a floating tool tracks its leading tip."""
    curve_data = curve_obj.data
    curve_data.dimensions = "3D"
    curve_data.bevel_depth = bevel_depth
    curve_data.bevel_resolution = 4
    curve_data.use_fill_caps = True
    if hasattr(curve_data, "bevel_factor_mapping_start"):
        curve_data.bevel_factor_mapping_start = "SPLINE"
    if hasattr(curve_data, "bevel_factor_mapping_end"):
        curve_data.bevel_factor_mapping_end = "SPLINE"
    curve_data.bevel_factor_start = 0.0
    curve_data.bevel_factor_end = 0.0
    curve_data.keyframe_insert(data_path="bevel_factor_end", frame=int(start_f))
    curve_data.bevel_factor_end = 1.0
    curve_data.keyframe_insert(data_path="bevel_factor_end", frame=int(end_f))
    _set_curve_interpolation(curve_data, "bevel_factor_end", "LINEAR")

    tool_obj.location = tool_tip_offset
    con = tool_obj.constraints.new(type="FOLLOW_PATH")
    con.target = curve_obj
    con.use_fixed_location = True
    con.offset_factor = 0.0
    con.keyframe_insert(data_path="offset_factor", frame=int(start_f))
    con.offset_factor = 1.0
    con.keyframe_insert(data_path="offset_factor", frame=int(end_f))
    _set_curve_interpolation(tool_obj, f'constraints["{con.name}"].offset_factor', "LINEAR")
