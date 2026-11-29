"""Rigged human figures (MPFB / MakeHuman) and Mixamo animation.

    from helpers import people
    rig = people.create_person(gender=0.0, age=0.4, skin="young_african_female", hair="braid01",
                               clothes=["female_elegantsuit01", "shoes02"], location=(0, 0, 0))
    people.apply_mixamo(rig, "assets/mixamo/Waving.fbx", start_frame=1)   # optional animation

create_person() builds a realistic, skinned body with a Mixamo-compatible skeleton ("mixamorig:*"
bones), so animations from mixamo.com play on it directly. Body sliders run 0..1 with 0.5 as
average: gender (0 female, 1 male), age (0 = 1 year, ~0.19 = 11, 0.5 = 25, 1 = 90), muscle,
weight, height, proportions. Asset names come from list_assets(); with the CC0 system pack you
get 23 skins (e.g. "young_asian_male", "old_caucasian_female", "toon01"), 10 hairstyles, eyebrows,
eyelashes, teeth, and clothes (casual, elegant, sport and work suits, shoes, fedoras).
clothes=None (the default) dresses the person in a casual suit and shoes; clothes=[] leaves them
unclothed, which suits anatomy explainers only.

Mixamo animations: sign in at mixamo.com (free Adobe account), pick a motion, Download with
Format "FBX Binary", Skin "Without Skin", Frames per second matching the film (24), and save the
file under the project's assets/mixamo/. That download needs the user's own login, so the
pipeline cannot fetch it automatically.

Needs the MPFB extension plus the asset pack: npm run doctor -- --fix installs both.
"""
from __future__ import annotations

import os

import addon_utils
import bpy

MODULE = "bl_ext.blender_org.mpfb"


def _mpfb():
    if not any(m.__name__ == MODULE for m in addon_utils.modules()):
        raise RuntimeError("MPFB is not installed. Run: npm run doctor -- --fix")
    if not addon_utils.check(MODULE)[1]:
        addon_utils.enable(MODULE, default_set=True)
    from bl_ext.blender_org.mpfb.services.assetservice import AssetService
    from bl_ext.blender_org.mpfb.services.humanservice import HumanService
    from bl_ext.blender_org.mpfb.services.targetservice import TargetService

    return HumanService, AssetService, TargetService


_KINDS = {
    "skins": "mhmat",
    "eyes": "mhclo",
    "eyebrows": "mhclo",
    "eyelashes": "mhclo",
    "teeth": "mhclo",
    "hair": "mhclo",
    "clothes": "mhclo",
}


def list_assets(kind: str = "skins") -> list[str]:
    """Names usable in create_person(). kind: skins, eyes, eyebrows, eyelashes, teeth, hair, clothes."""
    _, AssetService, _ = _mpfb()
    lister = AssetService.list_mhmat_assets if _KINDS[kind] == "mhmat" else AssetService.list_mhclo_assets
    return sorted({p.stem for p in lister(kind)})


def _asset_path(kind: str, name: str) -> str:
    _, AssetService, _ = _mpfb()
    lister = AssetService.list_mhmat_assets if _KINDS[kind] == "mhmat" else AssetService.list_mhclo_assets
    for p in lister(kind):
        if p.stem == name:
            return str(p)
    raise ValueError(f"no {kind} asset named {name!r}; available: {list_assets(kind)}")


def create_person(
    gender: float = 0.5,
    age: float = 0.5,
    muscle: float = 0.5,
    weight: float = 0.5,
    height: float = 0.5,
    proportions: float = 0.5,
    race: dict | None = None,
    skin: str | None = "young_caucasian_male",
    eyes: str | None = "low-poly",
    eyebrows: str | None = "eyebrow001",
    eyelashes: str | None = "eyelashes01",
    teeth: str | None = None,
    hair: str | None = "short02",
    clothes: list[str] | tuple[str, ...] | None = None,
    rig: str = "mixamo",
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    rotation_z: float = 0.0,
    name: str = "Person",
) -> bpy.types.Object:
    """Create a person standing on z=0 at `location` (metres, ~1.7 m tall at average height).
    Returns the armature object: move, rotate and animate that. The body mesh is its child.
    `rig` may also be "default", "game_engine" or None (no skeleton; returns the mesh)."""
    HumanService, _, TargetService = _mpfb()
    macro = TargetService.get_default_macro_info_dict()
    macro.update(gender=gender, age=age, muscle=muscle, weight=weight, height=height, proportions=proportions)
    if race:
        macro["race"] = {**macro["race"], **race}
    body = HumanService.create_human(macro_detail_dict=macro, feet_on_ground=True, scale=0.1)
    body.name = name

    # Skeleton first, so hair, eyes and clothes are bound to it and follow the animation
    top = body
    if rig:
        top = HumanService.add_builtin_rig(body, rig, import_weights=True)
        top.name = f"{name}.rig"

    if clothes is None:  # dressed by default: a casual outfit and shoes
        clothes = ["female_casualsuit01" if gender < 0.5 else "male_casualsuit01", "shoes01"]
    if skin:
        HumanService.set_character_skin(_asset_path("skins", skin), body)
    for kind, value in (("eyes", eyes), ("eyebrows", eyebrows), ("eyelashes", eyelashes), ("teeth", teeth), ("hair", hair)):
        if value:
            HumanService.add_mhclo_asset(_asset_path(kind, value), body, asset_type=kind, material_type="MAKESKIN")
    for item in clothes:
        HumanService.add_mhclo_asset(_asset_path("clothes", item), body, asset_type="clothes", material_type="MAKESKIN")

    top.location = location
    top.rotation_euler.z = rotation_z
    return top


def apply_mixamo(
    armature: bpy.types.Object,
    fbx_path: str,
    start_frame: int = 1,
    in_place: bool = False,
) -> bpy.types.Action:
    """Play a Mixamo animation (FBX, "Without Skin") on a person made with rig="mixamo".

    Each bone of the person copies the matching Mixamo bone's motion, which is then baked into a
    normal Blender action starting at `start_frame`, and the imported FBX is deleted. in_place=True
    keeps the hips from travelling (useful for walk cycles you move yourself).
    """
    if not os.path.isabs(fbx_path):
        fbx_path = os.path.join(os.environ.get("MONTAGE_PROJECT_DIR") or os.getcwd(), fbx_path)
    if not os.path.isfile(fbx_path):
        raise FileNotFoundError(fbx_path)

    before = set(bpy.data.objects)
    bpy.ops.import_scene.fbx(filepath=fbx_path, automatic_bone_orientation=False, ignore_leaf_bones=True)
    imported = [o for o in bpy.data.objects if o not in before]
    added: list = []
    src_action = None
    baked = False
    try:
        src = next((o for o in imported if o.type == "ARMATURE"), None)
        if src is None:
            raise ValueError(f"{fbx_path} contains no armature")
        if not (src.animation_data and src.animation_data.action):
            raise ValueError(f"{fbx_path} contains no animation")
        src_action = src.animation_data.action
        f0, f1 = (int(round(v)) for v in src_action.frame_range)

        # Line the source up with the person so world-space copying lands in the right place
        src.location = armature.location
        src.rotation_euler = armature.rotation_euler

        names = {b.name for b in src.pose.bones}
        for pb in armature.pose.bones:
            if pb.name not in names:
                continue
            c = pb.constraints.new("COPY_ROTATION")
            c.target, c.subtarget = src, pb.name
            added.append((pb, c))
            if pb.name.endswith("Hips") and not in_place:
                loc = pb.constraints.new("COPY_LOCATION")
                loc.target, loc.subtarget = src, pb.name
                added.append((pb, loc))
        if not added:
            raise ValueError("no matching bones: create the person with rig='mixamo'")

        # Bake the constrained motion into keyframes on the person
        view_layer = bpy.context.view_layer
        for o in view_layer.objects:
            o.select_set(False)
        view_layer.objects.active = armature
        armature.select_set(True)
        bpy.ops.object.mode_set(mode="POSE")
        bpy.ops.pose.select_all(action="SELECT")
        bpy.ops.nla.bake(frame_start=f0, frame_end=f1, only_selected=True, visual_keying=True,
                         clear_constraints=True, use_current_action=False, bake_types={"POSE"})
        bpy.ops.object.mode_set(mode="OBJECT")
        baked = True
        action = armature.animation_data.action
        action.name = f"{armature.name}_{os.path.splitext(os.path.basename(fbx_path))[0]}"
        _shift_action(armature, start_frame - f0)
        return action
    finally:
        # Always leave the scene clean: no stray FBX skeleton, no half-applied constraints
        if bpy.context.object is not None and bpy.context.object.mode != "OBJECT":
            bpy.ops.object.mode_set(mode="OBJECT")
        if not baked:
            for pb, c in added:
                if c.name in pb.constraints:
                    pb.constraints.remove(c)
        for o in imported:
            data = o.data
            bpy.data.objects.remove(o, do_unlink=True)
            if isinstance(data, bpy.types.Armature) and data.users == 0:
                bpy.data.armatures.remove(data)
        if src_action is not None and src_action.users == 0:
            bpy.data.actions.remove(src_action)


def _shift_action(obj: bpy.types.Object, offset: int) -> None:
    if not offset or not obj.animation_data or not obj.animation_data.action:
        return
    act = obj.animation_data.action
    curves = list(getattr(act, "fcurves", []) or [])
    if not curves:  # Blender 5.x layered actions
        for layer in act.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    curves.extend(bag.fcurves)
    for fc in curves:
        for kp in fc.keyframe_points:
            kp.co.x += offset
            kp.handle_left.x += offset
            kp.handle_right.x += offset
