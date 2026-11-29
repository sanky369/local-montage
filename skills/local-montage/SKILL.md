---
name: local-montage
description: Direct and produce code-driven 3D & 2D motion films locally using Blender 5.3, HyperFrames, FFmpeg, and the local-montage MCP studio.
---

# local-montage Directing Playbook

You are directing films inside `local-montage`, a deterministic, code-driven 3D + motion graphics video studio. Every shot is real code (`shots/*.py` for Blender 3D, `shots/*/index.html` for HyperFrames 2D) compiled onto a single Git-versioned timeline.

## 1. Pre-Production & Pacing

- **Pitch 3 visual concepts first** when asked for an open-ended film (vary visual metaphor, camera language, and palette).
- **Animatic before shaders (> 20s films):** For narrative films longer than 20 seconds, generate a fast `"animatic"` cut (`cut` with `mode: "animatic"`) first so the user can approve story beats, pacing, and camera framing in seconds before committing GPU time to lit 3D renders.
- **Score & foley are first-class cues:** Plan one continuous music arc plus frame-accurate foley cues in `timeline.json` (`cues` / `tracks.audio`) synced to page turns, strokes, impacts, light reveals, and title drops. Search local SFX with `audio_sfx_search` or generate cached BYOK stems with `audio_generate`.

## 2. Art Direction Guardrails

- **NEVER model realistic human hands, faces, or bodies in `bpy`.** Coding agents excel at stylized worlds and fail at realistic human anatomy. Use stylized geometric/toy characters (conical cloaks, spheres, capsules, glossy boots), silhouettes, or animated floating objects/tools (e.g., a floating pencil).
- **Default to `EEVEE_NEXT` for stylized lighting:** Call `lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft"|"final")` so scenes automatically get `AgX` color management, `AgX - Medium High Contrast`, `Fog Glow` compositor bloom, and EEVEE raytracing + volumetric shadows (5–10x faster locally than Cycles). Reserve `engine="CYCLES"` for physical glass refraction or path-traced caustics.
- **Timeline overrides during `cut`:** `timeline.json` (`project.width`, `project.height`, `project.fps`, `clip.engine`, `clip.samples`) and `cut(mode)` (`animatic` | `draft` | `final`) take precedence over resolution/sample defaults set inside a shot script. Set `clip.samples` explicitly on `timeline.json` when a shot needs high sample counts.

## 3. Blender 5.3 Helper Signatures (`from helpers import lookdev, animation, textures`)

- `lookdev.setup_cinematic_render(scene=None, engine="EEVEE_NEXT", quality="draft", bloom=True, bloom_threshold=1.0, bloom_strength=0.22, width=None, height=None, fps=None, samples=None)`
- `lookdev.add_wet_asphalt_floor(size=200.0, puddle_scale=3.5, name="WetAsphaltFloor", z=0.0)`
- `lookdev.add_world_atmosphere(scene=None, density=0.012, bg_color=(0.008, 0.012, 0.022), volume_color=(0.45, 0.55, 0.72), anisotropy=0.55)`
- `lookdev.make_procedural_material(preset, name=None, **overrides)` — presets: `"wood_desk"`, `"matte_paper"`, `"clay_toy"`, `"glossy_rubber"`, `"cratered_moon"`, `"emissive_lightbox"`
- `lookdev.setup_studio_lighting(target=(0, 0, 0), mood="warm_key"|"moonlight"|"product")`
- `lookdev.scatter_instances(source_obj, positions, name_prefix="Inst", rotations_z=None)`
- `animation.ease_in_out(target, data_path, keyframes)` — e.g. `[(1, (0, 0, 0)), (48, (0, 0, 1.5))]`
- `animation.spring_pop_in(obj, start_frame, duration_frames=12, overshoot=1.15, final_scale=(1, 1, 1))`
- `animation.look_at_target(obj, target, frame_start=None, frame_end=None)`
- `animation.smooth_camera_dolly(cam, start_pos, end_pos, target, start_f, end_f)`
- `animation.subtle_handheld(cam, amp=0.012, freq=1.5, start_f=1, end_f=120, step=4)`
- `animation.animate_stroke_with_tool(curve_obj, tool_obj, start_f, end_f, bevel_depth=0.008, tool_tip_offset=(0, 0, 0))`
- `textures.apply_image_or_movie_texture(obj, media_path, emissive=False, emissive_strength=2.0, start_frame=1, frame_duration=None, fit_aspect=False, roughness=0.75)`

## 4. HyperFrames 2D Composition Boilerplate

Call `shot_write` with `initHyperframes: true` on `shots/s02_title/index.html`, then register a paused GSAP timeline on `window.__timelines["main"]`. For transparent overlays over 3D shots, set `html, body, #root { background: transparent !important; }` and mark the overlay `transparent: true` in `timeline.json`:

```html
<!doctype html>
<html lang="en" data-resolution="landscape">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=1920, height=1080" />
  <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body, #root { width: 1920px; height: 1080px; background: transparent !important; overflow: hidden; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="3" data-width="1920" data-height="1080">
    <h1 id="title" class="clip" data-start="0" data-duration="3">Title</h1>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("#title", { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.6, ease: "power3.out" }, 0);
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
    tl.seek(0);
  </script>
</body>
</html>
```

## 5. Modular Shots, 2D-to-3D Textures & `timeline.json` Schema

- Put shared sets/characters under `assets/*.py` (e.g. `assets/desk.py`) and import them from `shots/sXX_*.py`. The worker uses Python's `ast` module to trace transitive `assets.*` imports and texture references so edits invalidate only affected shots.
- Use `texture_render` (or `textures[]` in `timeline.json`) to render HyperFrames graphics or earlier `shot_mp4` clips into `assets/textures/*.png|mp4` before Blender 3D shots load them.
- Video clips play back-to-back in `tracks.video` array order; `startSec` on a video clip is not used for placement (only overlays, audio and cues are placed by `startSec`).
- Overlays: `"fit": "frame"` scales the overlay to fill the frame (default for `hyperframes`), `"fit": "native"` keeps its pixel size for logos and lower-thirds placed with `x`/`y` expressions such as `"W-w-40"` (default for `image`/`video`).
- `timeline.json` example passed to `timeline_write`:

```json
{
  "textures": [
    { "id": "sketch", "type": "hyperframes", "sourcePath": "shots/tex_sketch", "outputPath": "assets/textures/sketch.png", "format": "png", "atSec": 0.5 }
  ],
  "tracks": {
    "video": [
      { "id": "s01_desk", "type": "blender", "sourcePath": "shots/s01_desk.py", "durationSec": 3.0, "engine": "EEVEE_NEXT", "textureDeps": ["sketch"] },
      { "id": "s02_bus", "type": "blender", "sourcePath": "shots/s02_bus.py", "durationSec": 3.0, "engine": "EEVEE_NEXT", "transitionIn": { "type": "fadeblack", "durationSec": 0.4 } }
    ],
    "overlays": [
      { "id": "ov_title", "type": "hyperframes", "sourcePath": "shots/ov_title", "startSec": 3.2, "durationSec": 2.5, "x": 0, "y": 0, "opacity": 1, "transparent": true }
    ],
    "audio": []
  },
  "cues": [
    { "id": "score", "type": "music", "prompt": "intimate solo piano swelling to warm strings", "startSec": 0, "durationSec": 5.6, "volumeDb": -8, "fadeInSec": 0.2, "fadeOutSec": 0.6, "duckUnderVoice": true },
    { "id": "vo_intro", "type": "voice", "prompt": "Oh. It's you.", "startSec": 3.3, "volumeDb": 0, "pitchSemitones": 4 }
  ]
}
```

## 6. Mandatory Write → Look → Fix Loop & Notes Workflow

Never cut blindly:
1. **Write:** `shot_write` / `asset_import` / `texture_render`.
2. **Describe:** `blender_describe` (verifies frustum `in_frame` flags, transforms, lights).
3. **Look:** `blender_still` (1–3 frames) or `hyperframes_check` (lint + check + snapshots) — inspect every returned PNG before cutting.
4. **Cut & Review:** Run `cut` (`animatic` -> `draft` -> `final`), share the returned `studioUrl`, and inspect the 4 filmstrip frames.
5. **Notes Loop:** Call `notes_list` -> inspect both `[annotatedFullFramePng, croppedRegionPng]` -> optionally `version_blame` -> edit ONLY targeted shot/asset -> `blender_still` -> `cut` -> `notes_resolve`.
6. **Deliver:** Run `deliver(slug, cutHash, resolution="1080p"|"4k")` from the approved Git hash. The delivery keeps the timeline's own aspect ratio, fitted inside 1920x1080 / 3840x2160 (upright for portrait); only 16:9, 9:16 and 1:1 use HyperFrames resolution presets, other shapes render overlays at their composition size and scale them to the frame. `cutHash` and other version refs accept ancestry forms such as `HEAD~1`.
