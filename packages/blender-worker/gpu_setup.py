import bpy


def resolve_engine_name(requested: str | None) -> str:
    req = (requested or "EEVEE_NEXT").upper()
    if req in ("WORKBENCH", "BLENDER_WORKBENCH"):
        return "BLENDER_WORKBENCH"
    if req == "CYCLES":
        return "CYCLES"
    # Blender 5.0+ renamed BLENDER_EEVEE_NEXT back to BLENDER_EEVEE
    if bpy.app.version >= (5, 0, 0):
        return "BLENDER_EEVEE"
    return "BLENDER_EEVEE_NEXT"


def configure_cycles_gpu(scene: bpy.types.Scene) -> tuple[str, list[str]]:
    """Auto-configure Cycles GPU devices in priority order: OPTIX -> CUDA -> METAL -> HIP -> ONEAPI -> CPU."""
    prefs = bpy.context.preferences.addons.get("cycles")
    if prefs is None:
        return "CPU", []

    cprefs = prefs.preferences
    available_backends = ("OPTIX", "CUDA", "METAL", "HIP", "ONEAPI")
    selected_backend = "CPU"
    selected_devices: list[str] = []

    for backend in available_backends:
        try:
            cprefs.compute_device_type = backend
            cprefs.get_devices()
            matched = [d for d in cprefs.devices if d.type == backend]
            if matched:
                for d in cprefs.devices:
                    d.use = d.type == backend
                selected_backend = backend
                selected_devices = [d.name for d in matched]
                break
        except Exception:
            continue

    if selected_backend != "CPU":
        scene.cycles.device = "GPU"
    else:
        try:
            cprefs.compute_device_type = "NONE"
            cprefs.get_devices()
            for d in cprefs.devices:
                d.use = d.type == "CPU"
        except Exception:
            pass
        scene.cycles.device = "CPU"
        selected_devices = ["CPU"]

    if hasattr(scene.cycles, "use_denoising"):
        scene.cycles.use_denoising = True
    if hasattr(scene.cycles, "denoiser"):
        # OptiX denoising on NVIDIA RTX (fast, runs on the GPU); OpenImageDenoise everywhere else
        for denoiser in (("OPTIX", "OPENIMAGEDENOISE") if selected_backend == "OPTIX" else ("OPENIMAGEDENOISE",)):
            try:
                scene.cycles.denoiser = denoiser
                break
            except Exception:
                continue
    if hasattr(scene.cycles, "denoising_input_passes"):
        try:
            scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        except Exception:
            pass

    return selected_backend, selected_devices


def _fit_even_dimensions(base_w: int, base_h: int, max_dim: int) -> tuple[int, int]:
    """Scale (base_w, base_h) preserving exact aspect ratio with even >= 2 dimensions."""
    if base_w <= 0 or base_h <= 0:
        return 640, 360
    scale = min(max_dim / float(max(base_w, base_h)), 1.0)
    w = max(2, int(round((base_w * scale) / 2.0) * 2))
    h = max(2, int(round((base_h * scale) / 2.0) * 2))
    return w, h


def apply_render_profile(
    scene: bpy.types.Scene,
    profile: str = "draft",
    engine: str | None = None,
    width: int | None = None,
    height: int | None = None,
    fps: int | None = None,
    samples: int | None = None,
) -> dict:
    """Apply animatic, draft, or final render settings across Cycles, EEVEE, and Workbench."""
    prof = (profile or "draft").lower()
    base_w = int(width or scene.render.resolution_x or 1920)
    base_h = int(height or scene.render.resolution_y or 1080)
    target_fps = int(fps or scene.render.fps or 24)

    scene.render.fps = target_fps
    scene.render.resolution_percentage = 100

    if prof == "animatic":
        resolved_engine = "BLENDER_WORKBENCH"
        scene.render.engine = resolved_engine
        # Disable compositor (e.g., Fog Glow) on Workbench animatics
        if hasattr(scene, "compositing_node_group"):
            scene.compositing_node_group = None
        if hasattr(scene, "use_nodes"):
            scene.use_nodes = False
        scale = min(1280 / max(base_w, 1), 720 / max(base_h, 1), 1.0)
        scene.render.resolution_x = max(2, int(round(base_w * scale / 2) * 2))
        scene.render.resolution_y = max(2, int(round(base_h * scale / 2) * 2))
        if hasattr(scene.display, "shading"):
            scene.display.shading.light = "STUDIO"
            scene.display.shading.color_type = "MATERIAL"
            scene.display.shading.show_cavity = True
        return {
            "profile": "animatic",
            "engine": resolved_engine,
            "width": scene.render.resolution_x,
            "height": scene.render.resolution_y,
            "fps": target_fps,
            "gpu_backend": "WORKBENCH",
            "gpu_devices": [],
        }

    resolved_engine = resolve_engine_name(engine)
    scene.render.engine = resolved_engine

    if prof == "draft":
        draft_w, draft_h = _fit_even_dimensions(base_w, base_h, 640)
        scene.render.resolution_x = draft_w
        scene.render.resolution_y = draft_h
    else:
        scene.render.resolution_x = base_w
        scene.render.resolution_y = base_h

    gpu_backend = "CPU"
    gpu_devices: list[str] = []

    if resolved_engine == "CYCLES":
        gpu_backend, gpu_devices = configure_cycles_gpu(scene)
        if samples is not None:
            scene.cycles.samples = int(samples)
        elif prof == "draft":
            scene.cycles.samples = 16
        elif scene.cycles.samples in (4096, 128):
            # Only apply default final samples if script kept Blender factory defaults
            scene.cycles.samples = 64
        if hasattr(scene.cycles, "use_adaptive_sampling"):
            scene.cycles.use_adaptive_sampling = True
    elif resolved_engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        gpu_backend = "EEVEE_GPU"
        gpu_devices = ["OpenGL/Vulkan GPU"]
        eevee = scene.eevee
        if hasattr(eevee, "taa_render_samples"):
            if samples is not None:
                eevee.taa_render_samples = int(samples)
            elif prof == "draft":
                eevee.taa_render_samples = 16
            elif eevee.taa_render_samples == 64:
                eevee.taa_render_samples = 64
        if hasattr(eevee, "use_raytracing"):
            eevee.use_raytracing = True
        if hasattr(eevee, "use_volumetric_shadows"):
            eevee.use_volumetric_shadows = True
        if hasattr(eevee, "use_shadows"):
            eevee.use_shadows = True
        if hasattr(eevee, "shadow_pool_size"):
            try:
                eevee.shadow_pool_size = "512" if prof == "final" else "256"
            except Exception:
                pass

    return {
        "profile": prof,
        "engine": resolved_engine,
        "width": scene.render.resolution_x,
        "height": scene.render.resolution_y,
        "fps": target_fps,
        "gpu_backend": gpu_backend,
        "gpu_devices": gpu_devices,
    }
