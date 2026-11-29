"""Poly Haven HDRIs, textures and models (CC0: free for any use, no credit required).

    from helpers import polyhaven
    polyhaven.use_hdri("studio_small_09", resolution="2k", strength=1.0, rotation_deg=90)
    mat = polyhaven.texture_material("rock_wall_08", resolution="2k")
    obj.data.materials.append(mat)
    objs = polyhaven.import_model("wooden_chair_01")

Browse IDs at https://polyhaven.com (the ID is the last part of an asset's URL), or call
polyhaven.search("brick", kind="textures").

Files are downloaded once into <project>/assets/polyhaven/ and reused afterwards, so later renders
(and deliveries from the project's own git history) do not need the network.
"""
from __future__ import annotations

import json
import math
import os
import urllib.request

import bpy

API = "https://api.polyhaven.com"
_UA = {"User-Agent": "local-montage-blender-helper/1.0"}


def _project_dir(project_dir: str | None) -> str:
    # The worker chdirs into the project before running a shot; MONTAGE_PROJECT_DIR is set in its namespace
    return os.path.abspath(project_dir or os.environ.get("MONTAGE_PROJECT_DIR") or os.getcwd())


def _cache_dir(project_dir: str | None) -> str:
    d = os.path.join(_project_dir(project_dir), "assets", "polyhaven")
    os.makedirs(d, exist_ok=True)
    return d


def _get_json(url: str):
    with urllib.request.urlopen(urllib.request.Request(url, headers=_UA), timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def _download(url: str, dest: str) -> str:
    if os.path.isfile(dest) and os.path.getsize(dest) > 0:
        return dest
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    with urllib.request.urlopen(urllib.request.Request(url, headers=_UA), timeout=300) as r, open(tmp, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    os.replace(tmp, dest)
    return dest


def _files(asset_id: str, project_dir: str | None) -> dict:
    """The asset's file listing, cached next to the downloads so re-renders work offline."""
    path = os.path.join(_cache_dir(project_dir), asset_id, "files.json")
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    data = _get_json(f"{API}/files/{asset_id}")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return data


def _pick(entry: dict, resolution: str, formats: tuple[str, ...]) -> dict:
    res_order = [resolution] + [r for r in ("1k", "2k", "4k", "8k") if r != resolution]
    for res in res_order:
        by_fmt = entry.get(res)
        if not by_fmt:
            continue
        for fmt in formats:
            if fmt in by_fmt:
                return by_fmt[fmt]
    raise KeyError(f"no {formats} file at any resolution (asked for {resolution})")


def search(query: str = "", kind: str = "hdris", limit: int = 20) -> list[str]:
    """Asset IDs whose ID, name, tags or categories contain `query`. kind: hdris | textures | models."""
    data = _get_json(f"{API}/assets?t={kind}")
    q = query.lower()
    hits = []
    for aid, meta in data.items():
        hay = " ".join([aid, meta.get("name", "")] + meta.get("tags", []) + meta.get("categories", [])).lower()
        if q in hay:
            hits.append(aid)
    return hits[:limit]


def fetch_hdri(asset_id: str, resolution: str = "2k", project_dir: str | None = None) -> str:
    entry = _files(asset_id, project_dir)["hdri"]
    f = _pick(entry, resolution, ("hdr", "exr"))
    ext = os.path.splitext(f["url"])[1]
    return _download(f["url"], os.path.join(_cache_dir(project_dir), asset_id, f"{asset_id}_{resolution}{ext}"))


def use_hdri(
    asset_id: str,
    resolution: str = "2k",
    strength: float = 1.0,
    rotation_deg: float = 0.0,
    visible_to_camera: bool = True,
    scene: bpy.types.Scene | None = None,
    project_dir: str | None = None,
) -> bpy.types.World:
    """Light the scene with a Poly Haven HDRI. visible_to_camera=False keeps the lighting and
    reflections but shows a black background (useful under dark, stylised looks)."""
    sc = scene or bpy.context.scene
    path = fetch_hdri(asset_id, resolution, project_dir)
    world = bpy.data.worlds.new(f"PH_{asset_id}")
    sc.world = world
    nt = world.node_tree
    nt.nodes.clear()
    coord = nt.nodes.new("ShaderNodeTexCoord")
    mapping = nt.nodes.new("ShaderNodeMapping")
    mapping.inputs["Rotation"].default_value[2] = math.radians(rotation_deg)
    env = nt.nodes.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(path, check_existing=True)
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = float(strength)
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(coord.outputs["Generated"], mapping.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], env.inputs["Vector"])
    nt.links.new(env.outputs["Color"], bg.inputs["Color"])
    if visible_to_camera:
        nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    else:
        black = nt.nodes.new("ShaderNodeBackground")
        black.inputs["Color"].default_value = (0, 0, 0, 1)
        lp = nt.nodes.new("ShaderNodeLightPath")
        mix = nt.nodes.new("ShaderNodeMixShader")
        nt.links.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
        nt.links.new(bg.outputs["Background"], mix.inputs[1])
        nt.links.new(black.outputs["Background"], mix.inputs[2])
        nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return world


# Poly Haven map name -> (Principled input, is colour data)
_MAPS = {
    "Diffuse": ("Base Color", True),
    "Rough": ("Roughness", False),
    "Metal": ("Metallic", False),
    "nor_gl": ("Normal", False),
    "Displacement": ("Displacement", False),
}


def texture_material(
    asset_id: str,
    resolution: str = "2k",
    scale: float = 1.0,
    displacement: float = 0.0,
    project_dir: str | None = None,
) -> bpy.types.Material:
    """A Principled material from a Poly Haven texture set (colour, roughness, metal, normal, and
    optional displacement). `scale` repeats the texture more (>1) or less (<1) over the UVs."""
    files = _files(asset_id, project_dir)
    mat = bpy.data.materials.new(f"PH_{asset_id}")
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    out = nt.nodes["Material Output"]
    coord = nt.nodes.new("ShaderNodeTexCoord")
    mapping = nt.nodes.new("ShaderNodeMapping")
    mapping.inputs["Scale"].default_value = (scale, scale, scale)
    nt.links.new(coord.outputs["UV"], mapping.inputs["Vector"])
    for key, (target, is_color) in _MAPS.items():
        if key not in files:
            continue
        if key == "Displacement" and displacement <= 0:
            continue
        f = _pick(files[key], resolution, ("png", "jpg", "exr"))
        ext = os.path.splitext(f["url"])[1]
        path = _download(f["url"], os.path.join(_cache_dir(project_dir), asset_id, f"{asset_id}_{key}_{resolution}{ext}"))
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(path, check_existing=True)
        if not is_color:
            tex.image.colorspace_settings.name = "Non-Color"
        nt.links.new(mapping.outputs["Vector"], tex.inputs["Vector"])
        if key == "nor_gl":
            nm = nt.nodes.new("ShaderNodeNormalMap")
            nt.links.new(tex.outputs["Color"], nm.inputs["Color"])
            nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
        elif key == "Displacement":
            disp = nt.nodes.new("ShaderNodeDisplacement")
            disp.inputs["Scale"].default_value = float(displacement)
            nt.links.new(tex.outputs["Color"], disp.inputs["Height"])
            nt.links.new(disp.outputs["Displacement"], out.inputs["Displacement"])
            mat.displacement_method = "BOTH"
        else:
            nt.links.new(tex.outputs["Color"], bsdf.inputs[target])
    return mat


def import_model(
    asset_id: str,
    resolution: str = "1k",
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    project_dir: str | None = None,
) -> list[bpy.types.Object]:
    """Import a Poly Haven model (glTF with its textures) and return the new objects."""
    gltf = _pick(_files(asset_id, project_dir)["gltf"], resolution, ("gltf",))
    folder = os.path.join(_cache_dir(project_dir), asset_id, f"gltf_{resolution}")
    main = _download(gltf["url"], os.path.join(folder, os.path.basename(gltf["url"])))
    for rel, inc in (gltf.get("include") or {}).items():
        _download(inc["url"], os.path.join(folder, rel))
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=main)
    new = [o for o in bpy.data.objects if o not in before]
    for o in new:
        if o.parent is None:
            o.location = location
    return new
