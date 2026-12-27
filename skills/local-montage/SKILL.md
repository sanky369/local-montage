---
name: local-montage
description: Direct and produce code-driven 3D & 2D motion films locally using Blender 5.3, HyperFrames, Manim, FFmpeg, and the local-montage MCP studio, including real molecules, terrain, people, and Poly Haven assets for explainers.
---

# local-montage Directing Playbook

Work from the Local Montage repository root. Read `LINKED_EDITING.md` before linked narration, corrections, localization or packaging and `PRODUCTION.md` before operating the queue. Use only trusted shot code. The following tools preserve the approval sequence below.

- Start with `project_status`. Check missing inputs, untracked assets, language, render budget and pending decisions. Use `plan_edit`, then `preview_edit` for a cached working draft without writing the timeline. Apply with the expected revision and a fresh UUID requestId. Reuse that ID only when retrying the same request. Restore a backup using the previous revision and a new plan.
- For occlusion, enable Blender scene property `montage_mask_width` and opt into `follow.mask` for HTML. Inspect both the reveal and hidden frames. Check continuity and any translated labels at phone size. For acting, use the dialogue command, edit mouth cues and stage gaze and gestures separately.
- Inspect `review_cut` evidence. Pass its preview arguments to `preview_range` with phone and speaker monitoring when appropriate. Compare decoded frame ranges and stereo A/B dialogue via `compare_cuts`. A proposed preview never grants approval.
- Queue approved deliveries and package clean and optionally captioned versions. Review claims, rights, covers and subtitles. Use authorized retention exports or an explicitly requested read-only channel query. Keep publishing separate.

You are directing films inside `local-montage`, a deterministic, code-driven 3D + motion graphics video studio. Every shot is real code (`shots/*.py` for Blender 3D, `shots/*/index.html` for HyperFrames 2D, Manim scene files for math animation) compiled onto a single Git-versioned timeline.

## 1. Pre-Production & Pacing

Work through these steps in order. **Do not record the full narration or run a `final`/`deliver` render until pre-production (step 4) and the low-res draft (step 7) are approved.** Keep choices the user already made. If they delegate a choice, make it and tell them what you chose.

1. **Start with the subject.** Establish the audience, platform, emotional tone, teaching objective, misconception, visual metaphor and payoff. Write a shot plan with the tools and sound cues below. A new standalone film starts with original art direction. Never browse or recommend saved themes just because one fits, was successful, or was approved for another project. A shared subject, narrator or renderer does not imply a shared look.
   - For an open visual brief, develop three genuinely different concepts. Show how the same pivotal moment moves in each. Vary setting, composition, materials, camera and motion language. A palette swap is insufficient. Recommend one and explain how it helps viewers understand the idea and stay curious.
   - Call `direction_review` with the three concepts before recommending. Review its recent projects and inspect relevant existing frames or plans for older projects with no recorded direction. Change an accidental repeat, or explain an intentional overlap. Preserve explicit user choices, including a custom look, without reopening them.
   - Use `template_list` and `template_get` only for an explicit template request, a request to browse themes or a confirmed continuation of a specific established series. Resolve ambiguity before inheriting. Keep the approved look when revising an existing film unless the user requests a redesign.
2. **Confirm the visual direction and voice together.** Wait for the user to choose unless already specified or delegated. Pass the chosen original concept as `direction` to `project_create`, omitting `template`. For explicit reuse pass only the chosen template slug in `template`. Record the chosen design in PLAN.md including palette, typography, lighting, materials, camera, transitions, sound, and how Blender, HyperFrames and Manim share visual cues.
   - *Voice:* offer 2-4 named voices from the list below plus captions-only (if using a template, include its saved voice as the recommended default). Asking which provider to use is not enough; the user must pick a voice.
3. **Show samples of the chosen direction.** Render a representative style frame and short motion sample in the actual renderer (`blender_still`, `hyperframes_check` or `manim_preview`), and one script line per candidate voice with `audio_generate` (unless reusing an already-approved template voice and the user confirms reusing it). If the user rejects a sample, revise it and show it again.
4. **Get approval** of the sample still and the voice.
5. **Record the narration and measure it** before building shots. Derive each shot's `durationSec` and cue frames from the real audio with `audio_transcribe`. Trim the script now if it runs long. Copy approved narration to `assets/vo/` and reference via `filePath` in `tracks.audio`.
6. **Animatic (optional, for > 20s complex staging).** Run `cut` with `mode: "animatic"` (fast Workbench preview) when you want to validate camera blocking and pacing before lighting/shaders.
7. **MANDATORY fast low-res `draft` cut & user review.** Always run `cut(slug, mode="draft")` first (640px max / half-size, 16 samples). **Never skip straight to `final` or `deliver`** (`cut(mode="final")` refuses to run unless the latest draft cut matches the current project files, and `deliver` requires a recorded approval of the exact draft, resolution and profile; re-cut `draft` after every edit). Share the returned `studioUrl` and filmstrip frames, then address any Review Studio notes (`notes_list` -> edit targeted shot -> re-cut `draft` -> `notes_resolve`) until the user approves the rough cut.
8. **Ask final resolution (`1080p` vs `4K`) & render final delivery.** Once the draft is approved, **explicitly ask the user whether they want final `1080p` or `4K`** before starting the final render. Only after their explicit choice, call `draft_approve(slug, cutHash, resolution, profile, userConfirmed=true)`. Run `deliver(slug, cutHash, resolution="1080p"|"4k")` directly from the approved `cutHash` (for films over ~1 minute, run `deliver` in the background via `scripts/mcp-call.ts` — see Section 6).
9. **Offer to save as a reusable template.** Once the rough draft (step 7) or final `1080p`/`4K` delivery (step 8) is approved, ask the user whether they want to save the film's presentation style, fonts, colors, Blender visualization/lookdev, overlays, voice, and scripting style as a reusable template via `template_save` so it can seed future videos in the series.

**Voices.** Pass `voiceId` to `audio_generate` every time. Without it, ElevenLabs silently uses George. These are ElevenLabs premade voices:

| Voice | `voiceId` | Delivery |
|---|---|---|
| George | `JBFqnCBsd6RMkjVDRZzb` | British, warm storyteller |
| Alice | `Xb7hH8MSUJpSbSDYk0k2` | British, clear educator |
| Daniel | `onwK4e9ZLuTAKqWW03F9` | British, steady broadcaster |
| Matilda | `XrExE9yKIg1WjnnlVkGX` | American, knowledgeable, upbeat |
| Brian | `nPczCjzI2devNBz1zQrb` | American, deep, comforting |
| River | `SAz9YHcvj6GT2YYXdXww` | American, neutral, calm |

- For other voices, ask the user for an ID from their ElevenLabs library.
- With only `FAL_KEY` set, there is one American English voice and `voiceId` is ignored.
- With neither key, offer captions-only or ask the user for a recorded narration file.
- `audio_generate` writes to the project's `.montage/audio-cache/`. Copy the approved narration to `assets/vo/` and reference that file via `filePath` in `tracks.audio` (not a `prompt` cue in `cues`) so `deliver` uses the committed file offline without re-calling TTS.
- ElevenLabs Music can return 402 on accounts without a paid plan. Try one short music request early. If it fails, try `audio_sfx_search`, then ask the user for a track or tell them the film will have no music.

**Planning rules:**

- **Check the toolbox while planning (section 3b):** for each beat, ask whether a real thing would explain it better than an abstraction. That could be a real molecule, a real landscape, a real-world object or room, a person, or a Manim graph. Note the chosen tool per shot in the plan, along with any credits it requires.
- **Score & foley are first-class cues:** Plan one continuous music arc plus frame-accurate foley cues in `timeline.json` (`cues` / `tracks.audio`) synced to page turns, strokes, impacts, light reveals, and title drops. Search local SFX with `audio_sfx_search` or generate cached BYOK stems with `audio_generate`.

## 2. Art Direction Guardrails

- **Commit to one visual register per film, and one palette.** The toolbox (section 3b) mixes very different looks: photoreal Poly Haven and MPFB, satellite terrain, stylized emissive EEVEE, flat Manim vectors. Mixed freely, a film reads like a collage. Pick one register in the plan and bend every tool toward it:
  - **Dark stylized studio:** black world, emissive accents. Use `terrain.add_terrain(..., imagery=False)`, `polyhaven.use_hdri(..., visible_to_camera=False)`, molecules in the palette colours, people only as silhouettes or `toon01`.
  - **Daylight documentary:** visible Poly Haven HDRIs, satellite imagery, realistic people and props.

  Then write the palette's hex colours once (e.g. in `PLAN.md` or `assets/palette.py`) and reuse them in Blender materials, `molecules.load(color=...)`, Manim `color=` and KaTeX/HyperFrames CSS.
- **NEVER model realistic human hands, faces, or bodies in `bpy`.** Coding agents excel at stylized worlds and fail at realistic human anatomy. For stylized films use geometric/toy characters (conical cloaks, spheres, capsules, glossy boots), silhouettes, or animated floating objects/tools (e.g., a floating pencil). When the story genuinely needs a real-looking person (a scientist at a bench, a crowd, an anatomy explainer), generate one with `helpers.people` (section 3b) instead of modeling it.
- **Default to `EEVEE_NEXT` for stylized lighting:** Call `lookdev.setup_cinematic_render(scene, engine="EEVEE_NEXT", quality="draft"|"final")` so scenes automatically get `AgX` color management, `AgX - Medium High Contrast`, `Fog Glow` compositor bloom, and EEVEE raytracing + volumetric shadows (5–10x faster locally than Cycles).
- **Use Cycles for hero shots that need real light transport:** glass and liquids (refraction), caustics, soft contact shadows, realistic Poly Haven / MPFB materials in close-up. Set `"engine": "CYCLES"` and `"samples": 128-256` on that clip in `timeline.json` (the cut overrides the script). The worker picks OptiX on NVIDIA RTX GPUs and denoises with OptiX (OpenImageDenoise elsewhere), so 128 samples is usually clean. Keep everything else on EEVEE; mixed-engine timelines are fine.
- **Finish every 3D shot like a camera would:** after `setup_cinematic_render`, call `lookdev.add_cinematic_finish(scene)` for motion blur (180° shutter), a subtle barrel lens distortion with chromatic fringing, and a soft vignette. Add `streaks=0.1-0.25` for star glints on bright highlights (stars, sparks, lights). It is nearly free on both engines, and calling it again replaces the earlier settings. Skip it for flat diagrams and UI-like shots. For precision visuals (molecules, diagrams, architecture, maps) pass `dispersion=0.0, lens_distortion=-0.004`, because colour fringing at the frame edges reads as blur there.
- **Hand-held feel:** `camera_fx.add_shake(cam, "INVESTIGATION", influence=0.3-0.6, scale=0.3-0.6)` for documentary/observational shots; leave hero orbits and graphic shots steady.
- **Timeline overrides during `cut`:** `timeline.json` (`project.width`, `project.height`, `project.fps`, `clip.engine`, `clip.samples`) and `cut(mode)` (`animatic` | `draft` | `final`) take precedence over resolution/sample defaults set inside a shot script. Set `clip.samples` explicitly on `timeline.json` when a shot needs high sample counts.

## 3. Blender 5.3 Helper Signatures (`from helpers import lookdev, animation, textures`)

- `lookdev.setup_cinematic_render(scene=None, engine="EEVEE_NEXT", quality="draft", bloom=True, bloom_threshold=1.0, bloom_strength=0.22, width=None, height=None, fps=None, samples=None)`
- `lookdev.add_cinematic_finish(scene=None, motion_blur=True, shutter=0.5, streaks=0.0, streak_count=6, lens_distortion=-0.012, dispersion=0.006, vignette=0.25)` — call after `setup_cinematic_render`
- `camera_fx.add_shake(cam, shake_type="INVESTIGATION", influence=1.0, scale=1.0, speed=1.0, offset=0.0)` — types: `INVESTIGATION` (gentle drift), `THE_CLOSEUP`, `THE_WEDDING`, `WALK_TO_THE_STORE`, `HANDYCAM_RUN`, `OUT_CAR_WINDOW`, `BIKE_ON_GRAVEL_2D`, `SPACESHIP_SHAKE_2D`, `THE_ZEEK_2D`; works with TRACK_TO cameras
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

## 3b. Real-World Content Toolbox

Reach for these whenever the subject is something real. A real protein, mountain range, city, room or person on screen beats a stand-in. Downloads go once into a shared cache outside every project (`<repo>/.cache/downloads/`), so they never bloat a project's Git history. Later cuts and `deliver` reuse them offline. Each project keeps a small `assets/downloads.json` manifest listing source, licence, SHA-256 and credit line for everything it used. Don't copy downloaded files into `assets/` yourself. Run `npm run doctor` if a helper says its extension is missing; `npm run doctor -- --fix` installs it.

| The film shows... | Use |
|---|---|
| Proteins, enzymes, viruses, DNA/RNA, drugs, any molecule | `helpers.molecules` |
| A real place: mountains, valleys, coastlines, volcanoes, a city | `helpers.terrain` |
| Real-world objects, rooms, natural lighting, realistic surfaces | `helpers.polyhaven` |
| A person (doctor, worker, crowd, body), possibly moving | `helpers.people` (+ a Mixamo animation) |
| Graphs, plots, geometry, proofs, vectors, number lines | a `"manim"` clip or overlay (section 5) |
| An equation as a caption or annotation | KaTeX in a HyperFrames overlay (section 4) |

**`from helpers import molecules`** (Molecular Nodes; Protein Data Bank IDs from rcsb.org)
- `molecules.load(code, style="cartoon", selection=None, color=None, size=3.0, location=(0,0,0))` returns a Molecule; `.object` is the Blender object to animate; `.add_style(style, selection=..., color=...)` layers another look.
- Styles: `cartoon` / `ribbon` / `surface` for proteins; `ball_and_stick` / `sticks` for DNA and small molecules; `spheres` for every atom. Selections use MDAnalysis syntax: `"protein"`, `"nucleic"`, `"resname HEM"`, `"chainID A"`. Use `selection="nucleic"` for DNA so loose water molecules don't show.
- Examples: hemoglobin `4HHB` (+ `add_style("spheres", selection="resname HEM", color="#ff5a3c")` for the haem groups), B-DNA `1BNA`, insulin `4INS`, SARS-CoV-2 spike `6VXX`, ATP synthase `5ARA`, GFP `1EMA`.
- `molecules.load_file(path, ...)` for local `.pdb/.cif/.mol/.sdf`.

**`from helpers import terrain`** (real elevation + satellite imagery + OpenStreetMap)
- `terrain.add_terrain(lat, lon, radius_km=10, size=20, exaggeration=1.5, resolution=512, imagery=True)`: a square of real landscape centred at the origin, `size` units across, lowest point on z=0. `imagery=False` gives a height-tinted look that suits stylized films. Store `obj["elevation_min_m"]`/`["elevation_max_m"]` in captions.
- `terrain.add_buildings(lat, lon, radius_m=500, size=20, exaggeration=1.0, terrain=None)`: OSM buildings, including multipolygon blocks and landmarks, extruded to their mapped heights.
  - On a landscape, pass `terrain=land`, the object from `add_terrain`. Buildings then use the terrain's position and scale (so `size` is ignored), sit on the slope and follow the terrain if moved. The town can be anywhere inside the terrain square; it doesn't have to be the centre.
  - Without `terrain`, they stand on flat ground at z=0.
- Use 1.3–2.5 exaggeration for gentle terrain and 1.0–1.5 for the Alps or Himalaya. Light with a low sun (30–45° elevation) for relief.
- **Credits are required on screen or in the description:** elevation (Terrain Tiles / AWS Open Data), satellite imagery (EOX Sentinel-2 cloudless) and buildings (© OpenStreetMap contributors); molecules should credit the RCSB PDB. You don't need to remember the wording: in any shot script, `from helpers import downloads; downloads.credits()` returns the exact lines this project needs (read from `assets/downloads.json`). Put them on the end card or in the video description.
- BlenderGIS is also installed for GIS files the user provides: `addon_utils.enable("BlenderGIS")`, then `bpy.ops.importgis.georaster(filepath=...)` (GeoTIFF DEM), `.shapefile(filepath=...)`, `.osm_file(filepath=...)`.

**`from helpers import polyhaven`** (CC0, no credit needed; IDs from polyhaven.com URLs)
- `polyhaven.use_hdri(asset_id, resolution="2k", strength=1.0, rotation_deg=0, visible_to_camera=True)`: realistic image-based lighting and reflections. `visible_to_camera=False` keeps the light but shows black, which suits dark stylized films that still want believable reflections.
- `polyhaven.texture_material(asset_id, resolution="2k", scale=1.0, displacement=0.0)` returns a full PBR material.
- `polyhaven.import_model(asset_id, resolution="1k", location=(0,0,0))` returns a list of objects (furniture, props, plants, rocks).
- `polyhaven.search("forest", kind="hdris"|"textures"|"models")` returns IDs. Good defaults: HDRIs `studio_small_09` (neutral studio), `kloofendal_48d_partly_cloudy_puresky` (outdoor day), `moonless_golf` (night).

**`from helpers import people`** (MPFB/MakeHuman, CC0 assets; returns the armature)
- `people.create_person(gender=0.5, age=0.5, muscle=0.5, weight=0.5, height=0.5, proportions=0.5, skin="young_caucasian_male", eyes="low-poly", eyebrows="eyebrow001", eyelashes="eyelashes01", hair="short02", clothes=None, rig="mixamo", location=(0,0,0), rotation_z=0.0, name="Person")`
  - `gender` runs 0 (female) to 1 (male).
  - `age` 0.5 ≈ 25 years.
  - `clothes=None` dresses them in a casual suit and shoes.
  - Vary skin, hair, body and clothes across a cast for a diverse, realistic group.
  - The asset lists come from `people.list_assets("skins"|"hair"|"clothes"|...)`. Skins include young/middleage/old × african/asian/caucasian × female/male, plus `toon01`. Hair: `afro01 bob01 bob02 braid01 long01 ponytail01 short01-04`. Clothes: `female_casualsuit01/02 female_elegantsuit01 female_sportsuit01 male_casualsuit01-06 male_elegantsuit01 male_worksuit01 shoes01-06 fedora01`.
- `people.apply_mixamo(rig, "assets/mixamo/<motion>.fbx", start_frame=1, in_place=False)` plays a Mixamo animation on the person.
  - Mixamo needs the user's free Adobe login, so you cannot download motions yourself. Ask the user to download from mixamo.com with Format **FBX Binary**, Skin **Without Skin**, **24 fps**, and save it under `assets/mixamo/`.
  - Without a motion, people stand in an A-pose. Frame them mid-shot, or pose bones directly: `rig.pose.bones["mixamorig:RightArm"].rotation_euler`.
- People are realistic: keep them as supporting elements in explainers. Don't put them in extreme close-up, and use Cycles or EEVEE with a Poly Haven HDRI so the skin reads naturally.

## 3c. Custom Design Themes & Series Templates (`templates/<slug>/`)

Save and reuse complete video identities (presentation/scripting style, palette, typography, Blender visualization & shared helper modules, HyperFrames/Manim overlay conventions, and voice/audio design) across episodes in a series:

- `template_list()` — list saved templates (`slug`, `name`, `visualRegister`, `format`, `voiceName`, counts, preview status).
- `template_get(templateSlug, includeFiles=true)` — read the full `template.json` spec, bundled asset/reference file contents, and inline preview PNG.
- `project_create(slug, title, template="<slug>")` — inherits template `aspect`, `fps`, `width`/`height`, and `defaultEngine` (unless explicitly overridden), copies every `kind: "asset"` file (e.g. `assets/lattice.py`, `assets/palette.py`) into the new project's `assets/` (creating `assets/__init__.py` if needed), records `template` in `project.json`, and returns the design & presentation metadata plus `referenceFiles`.
- `template_save(templateSlug, name, description, sourceProjectSlug?, overwrite?, format?, visualRegister?, palette?, typography?, blenderStyle?, overlayStyle?, voiceAndAudio?, presentationStyle?, assetFiles?, referenceFiles?, previewImagePath?)`:
  - **`assetFiles`:** reusable modules/configs copied automatically into new projects (e.g. `["assets/lattice.py"]`).
  - **`referenceFiles`:** representative shot/overlay/plan examples (e.g. `["shots/ov_open/index.html", "shots/s01_open.py", "PLAN.md"]`) bundled for inspiration so agents study CSS classes, GSAP timings, camera style, and narration structure without copying old episode shots verbatim. Never bundle `.montage/`, `deliveries/`, `assets/vo/`, or `.mp4`/`.wav`/`.mp3` files.
  - **`previewImagePath`:** optional preview PNG (auto-captures latest cut's `poster.png` from `sourceProjectSlug` when omitted).
- `template_delete(templateSlug)` — delete a saved template folder cleanly.

**When to offer saving:** Ask the user right after they approve a **rough `draft` cut** or **final `1080p`/`4K` delivery** if they'd like to save the project's theme as a reusable template for future videos in the series.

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

**Equations in overlays (KaTeX):**
1. After `shot_write`, run `npx tsx scripts/add-katex.ts projects/<slug>/shots/<overlay>` once per overlay folder. It copies KaTeX into the folder's `assets/katex/`, so equations render offline.
2. Add `<link rel="stylesheet" href="assets/katex/katex.min.css" />` and `<script src="assets/katex/katex.min.js"></script>` to the page.
3. Render each equation before building the GSAP timeline: ``katex.render(String.raw`E = h\nu`, document.getElementById("eq1"), { displayMode: true })``.

It is synchronous and passes `hyperframes check`. Prefer it for any equation that appears as a caption or label.

**Word-accurate caption timing:** `audio_transcribe` (slug, mediaPath) returns per-word `start`/`end` seconds for narration. Use it to cue captions, highlights and on-screen terms to the exact word instead of guessing.

## 5. Modular Shots, 2D-to-3D Textures & `timeline.json` Schema

- **Manim clips (`"type": "manim"`)** for anything 3Blue1Brown-style: plotted functions, axes, vectors, geometric constructions, number lines, matrices, step-by-step derivations. Write a normal Manim Community scene file, for example `shots/m01_wave.py` with one `Scene` subclass (or set `"scene": "ClassName"` when the file has several). Use it in either of two places:
  - **On the video track:** a full-frame clip with Manim's background.
  - **In `overlays`:** transparent by default, layered over 3D shots with `fit: "frame"`.

  The compositor renders the scene at the timeline's resolution and fps (half size in draft cuts). It holds the last frame if the animation is shorter than `durationSec` and trims it if longer, then caches it like any shot.
  - LaTeX is optional. `npm run doctor` reports whether `latex` is on `PATH`. If it is not, use `Text` / `MarkupText` / `DecimalNumber`, not `MathTex` / `Tex`, and put formulas in a KaTeX overlay or ask the user to install LaTeX (MiKTeX on Windows, TeX Live or MacTeX on macOS, TeX Live on Linux).
  - Match the film's palette with hex colors (`color="#46e6ff"`), and keep text above ~30 px font size.
  - Check the scene with `manim_preview` before cutting. For a CLI alternative, use the following procedure. From the project folder, run `<repo>/.tools/manim-venv/Scripts/python -m manim render -s -ql shots/<file>.py [SceneName]` (`bin/python` on macOS/Linux). It writes the last frame as a PNG under `media/images/`; inspect it, then delete `media/`.
  - A file with several `Scene` classes needs `"scene"` on the clip; the cut fails with the list of names otherwise. Scenes run from the project folder, so `from assets import palette` works, and edits to imported `assets/*.py` re-render the clip.

  ```json
  { "id": "m01_wave", "type": "manim", "sourcePath": "shots/m01_wave.py", "durationSec": 6.0 }
  { "id": "ov_graph", "type": "manim", "sourcePath": "shots/m02_graph.py", "scene": "EnergyLevels", "startSec": 41.0, "durationSec": 5.0 }
  ```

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
3. **Look:** `blender_still` (1–3 frames) or `hyperframes_check` (lint + check + snapshots) — inspect every returned PNG before cutting. `blender_still` accepts at most 3 frames per call, so use several calls for a long shot: check the start, the end and every narration beat. Repeat after every camera or layout edit, because labels that fit before can leave the frame.
4. **Cut & Review (draft first!):** Always run `cut(slug, mode="draft")` first for fast low-res review (unless an explicit `animatic` precedes it), share the returned `studioUrl`, and inspect the 4 filmstrip frames. Inspect every `review.sheets` PNG (one row per shot, start/middle/end) and read `review.reportPath`. Check flagged ranges in the MP4 at the reported zero-based frames divided by fps. If `review.error` is set, inspect each shot manually. The scan is advisory and user approval is still required.
5. **Notes Loop:** Call `notes_list` -> inspect both `[annotatedFullFramePng, croppedRegionPng]` -> optionally `version_blame` -> edit ONLY targeted shot/asset -> `blender_still` -> `cut(mode="draft")` -> `notes_resolve`.
6. **Ask Resolution & Deliver (`1080p` vs `4K`):** Once the draft is approved, **ask the user whether they want `1080p` or `4k`**, then record their choice using `draft_approve` and run `deliver(slug, cutHash, resolution="1080p"|"4k")` from the approved Git hash. The delivery keeps the timeline's own aspect ratio, fitted inside 1920x1080 / 3840x2160 (upright for portrait); only 16:9, 9:16 and 1:1 use HyperFrames resolution presets, other shapes render overlays at their composition size and scale them to the frame. `cutHash` and other version refs accept ancestry forms such as `HEAD~1`.
7. **Save Series Theme (ask user):** After rough draft or final delivery approval, ask if the user wants to save this film's style via `template_save`.

**Blender pitfall:** `bpy.ops.object.transform_apply(scale=True)` also applies location and rotation, which moves the object's origin to the world origin and breaks later moves and scale animation. Always write `transform_apply(location=False, rotation=False, scale=True)`. If `blender_describe` shows correct locations but the still is wrong, look for this first.

## 7. Linked editing and durable jobs

Read [the production guide](../../PRODUCTION.md) and [linked timing reference](../../LINKED_EDITING.md). Start existing projects with `project_status`. For a new project use the subject-first workflow and sample approval procedure above. Render a single approved recording per linked shot. Use `recording_info` for duration and digest, then align words. Use stable word IDs, including separate IDs for repeated words. Never invent timings. Keep continuous recordings absolute unless the user approves segmentation.

- Use `npm run story -- SLUG` and the Studio storyboard for intent, takes and entities. Use `helpers.direction` for framing, `helpers.staging` for assembly, camera and viseme controls, and `helpers.performance` for acting. Use `packs/motion.js` with a local GSAP copy for 2D motion.
- Use `plan_edit`, inspect shifts, then `apply_edit` with the same revision. Resolve conflicts before cutting. Inspect every changed shot and cue. Use `preview_range` and `compare_cuts` on rendered cuts. Record an advisory as resolved only after checking the image and audio.
- Prefer `job_submit({slug})` for a long draft. Monitor with `job_status` and pause, resume, cancel or retry using `job_control`. After completion inspect `review_cut`, all sheets, and the Studio URL for the returned hash. Always obtain draft approval and the user's resolution choice.
- Only then call `draft_approve` and `job_submit({slug,delivery:{cutHash,resolution,profile}})`. MCP and CLI jobs use the same renderer slot. Keep all inputs in project Git. On completion inspect the delivered video, mix, captions, exact edit and credits. `package_release` is local only. Use `retention_import` only on authorized data for that exact release.
- For CLI usage or restart recovery see PRODUCTION.md. Never treat a successful technical test as user approval.
