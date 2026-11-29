"""Camera effects for shot scripts.

    from helpers import camera_fx
    camera_fx.add_shake(cam, "INVESTIGATION", influence=0.6, scale=0.4)

Hand-held shake comes from the Camera Shakify extension (extensions.blender.org/add-ons/camera-shakify).
The worker starts Blender with --factory-startup, which leaves user extensions switched off, so this
module enables it on demand. If the extension is not installed, add_shake() warns and does nothing,
so a shot still renders, just without shake.

Shake types: INVESTIGATION (gentle drift), THE_CLOSEUP, THE_WEDDING, WALK_TO_THE_STORE, HANDYCAM_RUN,
OUT_CAR_WINDOW, BIKE_ON_GRAVEL_2D, SPACESHIP_SHAKE_2D, THE_ZEEK_2D.
"""
import addon_utils
import bpy

SHAKIFY = "bl_ext.blender_org.camera_shakify"


def ensure_shakify() -> bool:
    """Enable Camera Shakify for this Blender session. Returns False if it isn't installed."""
    if any(m.__name__ == SHAKIFY for m in addon_utils.modules()):
        loaded, enabled = addon_utils.check(SHAKIFY)
        if not enabled:
            addon_utils.enable(SHAKIFY, default_set=True)
        return True
    print(f"[camera_fx] {SHAKIFY} is not installed; skipping camera shake")
    return False


def add_shake(cam, shake_type="INVESTIGATION", influence=1.0, scale=1.0, speed=1.0, offset=0.0):
    """Add one shake layer to camera object `cam`. Returns the shake item, or None if unavailable.

    influence: 0-1 strength. scale: size of the motion. speed: playback rate. offset: time offset in
    frames, so two cameras with the same shake don't move in lockstep.
    """
    if not ensure_shakify():
        return None
    view_layer = bpy.context.view_layer
    with bpy.context.temp_override(active_object=cam, object=cam, selected_objects=[cam]):
        prev = view_layer.objects.active
        view_layer.objects.active = cam
        bpy.ops.object.camera_shake_add()
        view_layer.objects.active = prev
    shake = cam.camera_shakes[cam.camera_shakes_active_index]
    shake.shake_type = shake_type
    shake.influence = influence
    shake.scale = scale
    shake.speed = speed
    shake.offset = offset
    return shake
