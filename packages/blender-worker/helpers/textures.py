import os
import bpy

MOVIE_EXTENSIONS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}


def apply_image_or_movie_texture(
    obj: bpy.types.Object,
    media_path: str,
    emissive: bool = False,
    emissive_strength: float = 2.0,
    start_frame: int = 1,
    frame_duration: int | None = None,
    fit_aspect: bool = False,
    roughness: float = 0.75,
) -> bpy.types.Material:
    """Map an image or rendered MP4 clip onto a 3D mesh via ImageTexture/MovieTexture."""
    abs_path = os.path.abspath(media_path)
    if not os.path.exists(abs_path):
        raise FileNotFoundError(f"Texture media file not found: {abs_path}")

    img = bpy.data.images.load(abs_path, check_existing=True)
    # Ensure warm worker reloads modified texture media from disk
    try:
        img.reload()
    except Exception:
        pass
    ext = os.path.splitext(abs_path)[1].lower()
    is_movie = ext in MOVIE_EXTENSIONS

    if is_movie:
        img.source = "MOVIE"

    if fit_aspect and img.size[0] > 0 and img.size[1] > 0:
        aspect = img.size[0] / img.size[1]
        obj.scale.x = obj.scale.y * aspect

    mat = bpy.data.materials.new(name=f"{obj.name}_TexMat")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    tex_node = nt.nodes.new("ShaderNodeTexImage")
    tex_node.image = img
    tex_node.extension = "CLIP"

    if is_movie:
        tex_node.image_user.use_auto_refresh = True
        tex_node.image_user.frame_start = int(start_frame)
        tex_node.image_user.frame_duration = int(frame_duration or getattr(img, "frame_duration", 240) or 240)
        tex_node.image_user.use_cyclic = True

    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    nt.links.new(tex_coord.outputs["UV"], tex_node.inputs["Vector"])

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    if emissive:
        # Pure emission without double-reflecting diffuse light
        bsdf.inputs["Base Color"].default_value = (0.0, 0.0, 0.0, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.5
        if "Emission Color" in bsdf.inputs:
            nt.links.new(tex_node.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = float(emissive_strength)
        nt.links.new(tex_node.outputs["Alpha"], bsdf.inputs["Alpha"])
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    else:
        bsdf.inputs["Roughness"].default_value = float(roughness)
        nt.links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
        nt.links.new(tex_node.outputs["Alpha"], bsdf.inputs["Alpha"])
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    if len(obj.data.materials) == 0:
        obj.data.materials.append(mat)
    else:
        obj.data.materials[0] = mat

    return mat
