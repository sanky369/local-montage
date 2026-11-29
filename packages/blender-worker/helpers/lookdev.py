import bpy
from mathutils import Vector
from gpu_setup import apply_render_profile, resolve_engine_name


def _ensure_fog_glow_compositor(
    scene: bpy.types.Scene,
    threshold: float = 1.0,
    strength: float = 0.22,
    size: float = 0.7,
) -> None:
    """Build or reuse a Fog Glow bloom compositor graph compatible with Blender 5.x and 4.x."""
    if bpy.app.version >= (5, 0, 0) and hasattr(scene, "compositing_node_group"):
        nt = bpy.data.node_groups.get("MontageComp")
        if nt is None or nt.bl_idname != "CompositorNodeTree":
            nt = bpy.data.node_groups.new("MontageComp", "CompositorNodeTree")
        else:
            nt.nodes.clear()
        if not any(s.name == "Image" and s.in_out == "OUTPUT" for s in nt.interface.items_tree):
            nt.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        scene.compositing_node_group = nt
        rl = nt.nodes.new("CompositorNodeRLayers")
        glare = nt.nodes.new("CompositorNodeGlare")
        out = nt.nodes.new("NodeGroupOutput")

        glare.inputs["Type"].default_value = "Fog Glow"
        if "Quality" in glare.inputs:
            glare.inputs["Quality"].default_value = "Medium"
        if "Threshold" in glare.inputs:
            glare.inputs["Threshold"].default_value = float(threshold)
        if "Strength" in glare.inputs:
            glare.inputs["Strength"].default_value = float(strength)
        if "Size" in glare.inputs:
            # Blender 5.x Size socket is a 0..1 factor; normalize if a 4.x integer (1..9) was passed
            norm_size = size / 9.0 if size > 1.0 else size
            glare.inputs["Size"].default_value = max(0.0, min(1.0, float(norm_size)))

        nt.links.new(rl.outputs["Image"], glare.inputs["Image"])
        nt.links.new(glare.outputs["Image"], out.inputs["Image"])
        return

    # Blender 4.x fallback
    scene.use_nodes = True
    nt = scene.node_tree
    nt.nodes.clear()
    rl = nt.nodes.new("CompositorNodeRLayers")
    glare = nt.nodes.new("CompositorNodeGlare")
    comp = nt.nodes.new("CompositorNodeComposite")
    glare.glare_type = "FOG_GLOW"
    glare.threshold = threshold
    glare.mix = max(-1.0, min(1.0, strength - 0.5))
    glare.size = int(round(size * 9.0 if size <= 1.0 else size))
    nt.links.new(rl.outputs["Image"], glare.inputs["Image"])
    nt.links.new(glare.outputs["Image"], comp.inputs["Image"])


def setup_cinematic_render(
    scene: bpy.types.Scene | None = None,
    engine: str = "EEVEE_NEXT",
    quality: str = "draft",
    bloom: bool = True,
    bloom_threshold: float = 1.0,
    bloom_strength: float = 0.22,
    width: int | None = None,
    height: int | None = None,
    fps: int | None = None,
    samples: int | None = None,
) -> dict:
    """Configure AgX color management, Fog Glow bloom, and EEVEE raytracing / Cycles GPU."""
    sc = scene or bpy.context.scene
    info = apply_render_profile(
        sc,
        profile=quality,
        engine=engine,
        width=width,
        height=height,
        fps=fps,
        samples=samples,
    )

    try:
        sc.view_settings.view_transform = "AgX"
        sc.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        pass
    sc.view_settings.exposure = 0.0

    if bloom and info["engine"] != "BLENDER_WORKBENCH":
        _ensure_fog_glow_compositor(sc, threshold=bloom_threshold, strength=bloom_strength)

    return info


def make_procedural_material(preset: str, name: str | None = None, **overrides) -> bpy.types.Material:
    """Create cinema-ready procedural materials without external textures."""
    mat_name = name or f"Mat_{preset}"
    mat = bpy.data.materials.new(name=mat_name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    p = preset.lower()

    if p == "wood_desk":
        mapping = nt.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (1.5, 10.0, 1.5)
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = overrides.get("scale", 6.0)
        noise.inputs["Detail"].default_value = 8.0
        noise.inputs["Distortion"].default_value = 1.2
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].position = 0.25
        ramp.color_ramp.elements[0].color = overrides.get("dark_color", (0.045, 0.024, 0.012, 1.0))
        ramp.color_ramp.elements[1].position = 0.78
        ramp.color_ramp.elements[1].color = overrides.get("light_color", (0.125, 0.072, 0.036, 1.0))
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.06
        nt.links.new(tex_coord.outputs["Object"], mapping.inputs["Vector"])
        nt.links.new(mapping.outputs["Vector"], noise.inputs["Vector"])
        nt.links.new(noise.outputs["Fac"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
        nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
        bsdf.inputs["Roughness"].default_value = overrides.get("roughness", 0.36)

    elif p == "matte_paper":
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 95.0
        noise.inputs["Detail"].default_value = 4.0
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.03
        nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
        nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
        bsdf.inputs["Base Color"].default_value = overrides.get("color", (0.86, 0.82, 0.75, 1.0))
        bsdf.inputs["Roughness"].default_value = overrides.get("roughness", 0.88)

    elif p == "clay_toy":
        bsdf.inputs["Base Color"].default_value = overrides.get("color", (0.28, 0.32, 0.42, 1.0))
        bsdf.inputs["Roughness"].default_value = overrides.get("roughness", 0.58)
        if "Subsurface Weight" in bsdf.inputs:
            bsdf.inputs["Subsurface Weight"].default_value = 0.12

    elif p == "glossy_rubber":
        bsdf.inputs["Base Color"].default_value = overrides.get("color", (0.95, 0.72, 0.08, 1.0))
        bsdf.inputs["Roughness"].default_value = overrides.get("roughness", 0.14)
        if "Coat Weight" in bsdf.inputs:
            bsdf.inputs["Coat Weight"].default_value = 0.5

    elif p == "cratered_moon":
        vor = nt.nodes.new("ShaderNodeTexVoronoi")
        vor.inputs["Scale"].default_value = 6.5
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 14.0
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "FLOAT"
        mix.inputs["Factor"].default_value = 0.45
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].color = (0.55, 0.56, 0.60, 1.0)
        ramp.color_ramp.elements[1].color = (0.95, 0.94, 0.90, 1.0)
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.35
        nt.links.new(tex_coord.outputs["Object"], vor.inputs["Vector"])
        nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
        nt.links.new(vor.outputs["Distance"], mix.inputs[2])
        nt.links.new(noise.outputs["Fac"], mix.inputs[3])
        nt.links.new(mix.outputs[0], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
        nt.links.new(mix.outputs[0], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
        if "Emission Color" in bsdf.inputs:
            nt.links.new(ramp.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = overrides.get("emission_strength", 2.4)
        bsdf.inputs["Roughness"].default_value = 0.92

    elif p == "emissive_lightbox":
        color = overrides.get("color", (1.0, 0.85, 0.62, 1.0))
        strength = overrides.get("emission_strength", 4.5)
        bsdf.inputs["Base Color"].default_value = color
        bsdf.inputs["Roughness"].default_value = 0.2
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = color
            bsdf.inputs["Emission Strength"].default_value = strength

    else:
        bsdf.inputs["Base Color"].default_value = overrides.get("color", (0.5, 0.5, 0.5, 1.0))
        bsdf.inputs["Roughness"].default_value = overrides.get("roughness", 0.5)

    return mat


def add_wet_asphalt_floor(
    size: float = 200.0,
    puddle_scale: float = 3.5,
    name: str = "WetAsphaltFloor",
    z: float = 0.0,
) -> bpy.types.Object:
    """Create a dark wet asphalt ground plane with procedural puddles driving roughness & bump."""
    bpy.ops.mesh.primitive_plane_add(size=size, location=(0.0, 0.0, z))
    plane = bpy.context.active_object
    plane.name = name

    mat = bpy.data.materials.new(name=f"{name}_Mat")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tex_coord = nt.nodes.new("ShaderNodeTexCoord")

    puddle_noise = nt.nodes.new("ShaderNodeTexNoise")
    puddle_noise.inputs["Scale"].default_value = puddle_scale
    puddle_noise.inputs["Detail"].default_value = 6.0
    puddle_noise.inputs["Roughness"].default_value = 0.58

    puddle_ramp = nt.nodes.new("ShaderNodeValToRGB")
    puddle_ramp.color_ramp.elements[0].position = 0.40
    puddle_ramp.color_ramp.elements[0].color = (0.02, 0.02, 0.02, 1.0)
    puddle_ramp.color_ramp.elements[1].position = 0.62
    puddle_ramp.color_ramp.elements[1].color = (0.42, 0.42, 0.42, 1.0)

    grit_noise = nt.nodes.new("ShaderNodeTexNoise")
    grit_noise.inputs["Scale"].default_value = puddle_scale * 22.0
    grit_noise.inputs["Detail"].default_value = 10.0

    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.08

    bsdf.inputs["Base Color"].default_value = (0.022, 0.024, 0.028, 1.0)
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.6

    nt.links.new(tex_coord.outputs["Object"], puddle_noise.inputs["Vector"])
    nt.links.new(tex_coord.outputs["Object"], grit_noise.inputs["Vector"])
    nt.links.new(puddle_noise.outputs["Fac"], puddle_ramp.inputs["Fac"])
    nt.links.new(puddle_ramp.outputs["Color"], bsdf.inputs["Roughness"])
    nt.links.new(grit_noise.outputs["Fac"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    plane.data.materials.append(mat)
    return plane


def add_world_atmosphere(
    scene: bpy.types.Scene | None = None,
    density: float = 0.012,
    bg_color: tuple[float, float, float] = (0.008, 0.012, 0.022),
    volume_color: tuple[float, float, float] = (0.45, 0.55, 0.72),
    anisotropy: float = 0.55,
) -> bpy.types.World:
    """Add dark atmospheric background + subtle volumetric scatter for glowing lamp cones."""
    sc = scene or bpy.context.scene
    world = sc.world or bpy.data.worlds.new("MontageWorld")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (*bg_color, 1.0)
    bg.inputs["Strength"].default_value = 0.6

    vol = nt.nodes.new("ShaderNodeVolumeScatter")
    vol.inputs["Color"].default_value = (*volume_color, 1.0)
    vol.inputs["Density"].default_value = density
    vol.inputs["Anisotropy"].default_value = anisotropy

    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    nt.links.new(vol.outputs["Volume"], out.inputs["Volume"])
    return world


def setup_studio_lighting(
    target: tuple[float, float, float] = (0.0, 0.0, 0.0),
    mood: str = "warm_key",
) -> list[bpy.types.Object]:
    """Create a reusable 3-point key/fill/rim light rig aimed at target."""
    t_vec = Vector(target)

    def _add_area(name: str, loc: tuple[float, float, float], energy: float, color: tuple[float, float, float], size: float):
        ldata = bpy.data.lights.new(name=name, type="AREA")
        ldata.energy = energy
        ldata.color = color
        ldata.size = size
        lobj = bpy.data.objects.new(name=name, object_data=ldata)
        bpy.context.collection.objects.link(lobj)
        lobj.location = loc
        direction = t_vec - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return lobj

    if mood == "moonlight":
        key_col, key_e = (0.55, 0.72, 1.0), 160.0
        fill_col, fill_e = (0.18, 0.24, 0.42), 35.0
        rim_col, rim_e = (0.95, 0.88, 0.72), 140.0
    elif mood == "product":
        key_col, key_e = (1.0, 0.96, 0.92), 260.0
        fill_col, fill_e = (0.72, 0.84, 1.0), 90.0
        rim_col, rim_e = (1.0, 0.98, 0.95), 220.0
    else:  # warm_key
        key_col, key_e = (1.0, 0.78, 0.48), 220.0
        fill_col, fill_e = (0.28, 0.42, 0.75), 45.0
        rim_col, rim_e = (1.0, 0.86, 0.64), 170.0

    key = _add_area("KeyLight", (t_vec.x + 3.2, t_vec.y - 3.0, t_vec.z + 3.4), key_e, key_col, 2.2)
    fill = _add_area("FillLight", (t_vec.x - 3.8, t_vec.y - 2.2, t_vec.z + 1.8), fill_e, fill_col, 3.8)
    rim = _add_area("RimLight", (t_vec.x - 1.5, t_vec.y + 3.8, t_vec.z + 2.8), rim_e, rim_col, 1.8)
    return [key, fill, rim]


def scatter_instances(
    source_obj: bpy.types.Object,
    positions: list[tuple[float, float, float]],
    name_prefix: str = "Inst",
    rotations_z: list[float] | None = None,
) -> list[bpy.types.Object]:
    """Instantiate shared mesh data across many positions for tiny VRAM overhead."""
    created: list[bpy.types.Object] = []
    col = bpy.context.collection
    for idx, pos in enumerate(positions):
        inst = bpy.data.objects.new(f"{name_prefix}_{idx:03d}", source_obj.data)
        inst.location = pos
        inst.scale = source_obj.scale
        inst.rotation_euler = source_obj.rotation_euler.copy()
        if rotations_z and idx < len(rotations_z):
            inst.rotation_euler.z = rotations_z[idx]
        col.objects.link(inst)
        created.append(inst)
    return created


def add_cinematic_finish(
    scene: bpy.types.Scene | None = None,
    motion_blur: bool = True,
    shutter: float = 0.5,
    streaks: float = 0.0,
    streak_count: int = 6,
    lens_distortion: float = -0.012,
    dispersion: float = 0.006,
    vignette: float = 0.25,
) -> dict:
    """Camera-like finishing after setup_cinematic_render(): motion blur, star streaks on highlights,
    barrel lens distortion with chromatic fringing, and a soft vignette. Cheap on both engines.

    shutter: fraction of a frame the shutter is open (0.5 = 180-degree film look).
    streaks: strength of star/anamorphic glints on bright highlights (0 = off, ~0.15 subtle).
    lens_distortion: negative = barrel (wide lens), positive = pincushion; keep within +-0.05.
    dispersion: chromatic aberration at the frame edges; keep under ~0.02. Use 0 (and a smaller
        lens_distortion) for precision visuals such as molecules, diagrams and architecture, where
        colour fringing at the edges reads as blur.
    vignette: 0..1 darkening of the corners; resolution-independent.
    Safe to call again (it replaces the previous finish) and works with bloom=False.
    Blender 5.x only (compositor node groups); on 4.x it sets motion blur and returns.
    """
    sc = scene or bpy.context.scene
    sc.render.use_motion_blur = bool(motion_blur)
    sc.render.motion_blur_shutter = float(shutter)
    if motion_blur and hasattr(sc, "eevee") and hasattr(sc.eevee, "motion_blur_steps"):
        sc.eevee.motion_blur_steps = max(sc.eevee.motion_blur_steps, 2)

    if bpy.app.version < (5, 0, 0) or not hasattr(sc, "compositing_node_group"):
        return {"motion_blur": motion_blur, "compositor": False}

    nt = sc.compositing_node_group
    if nt is None:  # setup_cinematic_render(bloom=False): build a plain render -> output graph
        nt = bpy.data.node_groups.get("MontageComp")
        if nt is None or nt.bl_idname != "CompositorNodeTree":
            nt = bpy.data.node_groups.new("MontageComp", "CompositorNodeTree")
        else:
            nt.nodes.clear()
        if not any(s.name == "Image" and s.in_out == "OUTPUT" for s in nt.interface.items_tree):
            nt.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        sc.compositing_node_group = nt
    out = next((n for n in nt.nodes if n.bl_idname == "NodeGroupOutput"), None) or nt.nodes.new("NodeGroupOutput")
    if not out.inputs["Image"].is_linked:
        rl = next((n for n in nt.nodes if n.bl_idname == "CompositorNodeRLayers"), None) or nt.nodes.new("CompositorNodeRLayers")
        nt.links.new(rl.outputs["Image"], out.inputs["Image"])

    # Find what feeds the output before any earlier finish, so calling this again replaces it
    src = out.inputs["Image"].links[0].from_socket
    while src.node.name.startswith("Finish_"):
        upstream = next(
            (s for s in src.node.inputs if s.is_linked and s.name in ("Image", "A") and s.type == "RGBA"), None
        )
        if upstream is None:
            break
        src = upstream.links[0].from_socket
    for n in [n for n in nt.nodes if n.name.startswith("Finish_")]:
        nt.nodes.remove(n)

    def node(kind, name):
        n = nt.nodes.new(kind)
        n.name = name
        return n

    if streaks > 0:
        g = node("CompositorNodeGlare", "Finish_Streaks")
        g.inputs["Type"].default_value = "Streaks"
        g.inputs["Threshold"].default_value = 1.0
        g.inputs["Strength"].default_value = float(streaks)
        g.inputs["Streaks"].default_value = int(streak_count)
        g.inputs["Streaks Angle"].default_value = 0.35
        nt.links.new(src, g.inputs["Image"])
        src = g.outputs["Image"]

    if lens_distortion or dispersion:
        ld = node("CompositorNodeLensdist", "Finish_Lens")
        ld.inputs["Distortion"].default_value = float(lens_distortion)
        ld.inputs["Dispersion"].default_value = float(dispersion)
        ld.inputs["Fit"].default_value = True  # scale up so barrel distortion leaves no black corners
        nt.links.new(src, ld.inputs["Image"])
        src = ld.outputs["Image"]

    if vignette > 0:
        # Radial falloff from normalized (0..1) frame coordinates, so the look is identical at
        # draft, 1080p and 4K: full brightness inside ~40% of the half-diagonal, smooth to the corners.
        coords = node("CompositorNodeImageCoordinates", "Finish_VignetteCoords")
        nt.links.new(src, coords.inputs["Image"])
        centred = node("ShaderNodeVectorMath", "Finish_VignetteCentre")
        centred.operation = "SUBTRACT"
        centred.inputs[1].default_value = (0.5, 0.5, 0.0)
        nt.links.new(coords.outputs["Normalized"], centred.inputs[0])
        dist = node("ShaderNodeVectorMath", "Finish_VignetteDist")
        dist.operation = "LENGTH"
        nt.links.new(centred.outputs["Vector"], dist.inputs[0])
        falloff = node("ShaderNodeMapRange", "Finish_VignetteFalloff")
        falloff.interpolation_type = "SMOOTHSTEP"
        falloff.inputs["From Min"].default_value = 0.28
        falloff.inputs["From Max"].default_value = 0.72
        falloff.inputs["To Min"].default_value = 1.0
        falloff.inputs["To Max"].default_value = 0.0
        nt.links.new(dist.outputs["Value"], falloff.inputs["Value"])
        mix = node("ShaderNodeMix", "Finish_Vignette")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        # ShaderNodeMix has one A/B/Result socket per data type; pick the colour ones
        fac = next(s for s in mix.inputs if s.name == "Factor" and s.type == "VALUE")
        a = next(s for s in mix.inputs if s.name == "A" and s.type == "RGBA")
        b = next(s for s in mix.inputs if s.name == "B" and s.type == "RGBA")
        fac.default_value = float(vignette)
        nt.links.new(src, a)
        nt.links.new(falloff.outputs["Result"], b)
        src = next(s for s in mix.outputs if s.type == "RGBA")

    nt.links.new(src, out.inputs["Image"])
    return {"motion_blur": motion_blur, "compositor": True}
