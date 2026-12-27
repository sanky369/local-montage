# Production tools

See [Linked editing](LINKED_EDITING.md) for script, shot, word and sample timing, rendering and release tools.

Run `npm run build` after changing the TypeScript packages. Use trusted project files only. Shot scripts run as your user. The project guides and approval sequence in [the directing skill](skills/local-montage/SKILL.md) apply throughout.

## 1 · Direct and inspect

Blender scripts can import `from helpers.direction import Clock, frame_subjects, audition`. The clock accepts the `words` array returned by `audio_transcribe`. Times in seconds become one-based Blender frame numbers. The origin is the start of this shot on the narration track.

```python
clock = Clock(words, fps=24, origin=8.25)
events = clock.beats(intro="a number", repeat=("a number", 2))
frame_subjects(camera, [subject, label], direction=(1,-3,1), margin=.12)
audition(camera, [subject, label], output="/absolute/path/to/angles.png")
```

Use a free camera and inspect the sheet before locking the shot. The size estimate in `blender_describe` uses projected text bounds. It cannot measure occlusion or contrast. Run the Blender script `scripts/benchmark-direction.py` for framing and label checks across three aspect ratios. It writes a three-view sheet and scene metrics to `.tools/benchmarks`. Run `npm run verify:draft` for temporal checks. Review flags in Studio, record a note, revise, re-cut and resolve the note against the replacement cut.

## 2 · Queue and recover

The CLI uses a single GPU slot per checkout. Queued submissions create project Git commits. Include all project inputs in Git, including the approved local voice files. Use relative project paths. The job records Blender and FFmpeg paths, sizes, modification times, Node version and worker code digest. The snapshot does not include system fonts, drivers, downloaded libraries, remote services or arbitrary files read by shot code. Keep these stable.

```text
npm run jobs -- estimate SLUG 200 0.25
npm run jobs -- submit SLUG
npm run jobs -- list SLUG
npm run jobs -- status SLUG UUID
npm run jobs -- logs SLUG UUID
npm run jobs -- pause SLUG UUID
npm run jobs -- resume SLUG UUID
npm run jobs -- retry SLUG UUID
npm run jobs -- cancel SLUG UUID
```

The estimate extrapolates from the latest draft. The optional numbers are watts and price per kWh. Cache state can change the estimate substantially. Pause and cancel take effect at stage boundaries. After a restart use resume on the same UUID. Blender keeps incomplete sequences under `.montage/tmp/frames`, checks PNG dimensions and CRCs on retry and skips complete frames. Bake stateful simulations first. Do not mix direct cuts or still requests with active jobs.

After the user approves the identified draft and chooses resolution, record their choice and queue the corresponding delivery. Replace both occurrences of 1080p with 4k if chosen.

```text
npm run jobs -- approve SLUG HASH 1080p
npm run jobs -- deliver SLUG HASH 1080p
```

All delivery routes require the same explicit draft approval, bound to the rendered draft digest, chosen resolution and profile. For MOV, append `prores` or `dnxhr` after the resolution in both commands. Legacy records without a digest need confirmation. The MCP equivalent is `draft_approve` with `userConfirmed: true`, followed by `deliver` or `job_submit`. Never record a choice on behalf of a user who has not made it.

## 3 · Story and continuity

Run `npm run story -- SLUG` after writing the timeline. It creates a project-local `story.json` when absent and rebuilds `.montage/tmp/board/board.html`. Re-run to check continuity, beat ordering and camera references. Story order and selected takes drive picture assembly. Legacy audio and overlays retain absolute positions. Linked lines, captions, events and bindings follow the resolved edit. Keep shot IDs in sync when adding clips.

A shot can contain the following fields. Add entities using the Blender object names from `blender_describe`. A stable entity ID across shots enables continuity warnings. Supply the shot ID to still and describe calls if multiple clips reuse a script.

```json
{
  "id":"intro", "intent":"Reveal the dial", "transcript":"Watch the dial.",
  "takes":["shots/dial.py","shots/dial_alt.py"], "take":0, "stage":"blocked",
  "entities":[{"id":"dial","object":"Dial","role":"subject","scale":1.1}],
  "camera":{"subjects":["dial"],"direction":[0,-3,1],"margin":0.12},
  "beats":[{"sec":0.5,"action":"Reveal","target":"dial"}]
}
```

Stages are planned, blocked, review, revise and accepted. These labels do not grant delivery approval. Beats add Blender markers. Use the clock or animation functions to implement movement.

## 4 · Packs, effects and sound

- Load `packs/ink.json` with `helpers.production.apply_pack` for a three-light setup and four reusable materials. Copy the pack into project assets and list it in clip dependencies when using it in a production.
- `stagger`, `explode`, `instances` and `rigid` drive motion, Geometry Nodes and physics. `finish_layers` sets up Cycles depth, normal, index and AO passes with an AO multiply. The normal video pipeline outputs the composite.
- `python scripts/catalog.py projects/SLUG/assets [substring]` emits a SHA-256 inventory. Keep licensing and credits in the existing download manifest.
- `python scripts/soundtrack.py score.wav 120 1.5 4.0 12.4` makes a 120-second stereo bed with synchronized accents using NumPy. Register the result as music with voice ducking.

## 5 · Review Studio

Open Storyboard in the right sidebar. Edit the shot intent, transcript text and active take. Shift-click a tracked subject in the player or select it by name. Picking uses projected bounding boxes sorted by near depth. It cannot see through compositing or distinguish exact silhouettes. Commands include `frame subject`, `larger`, `smaller`, `move left`, `move right`, `move up`, `move down`, `hide`, `show` and a hex color. Movement uses world X and Z. Reframing fits the chosen subject to the current aspect with a free camera. Save edits to the working story and re-cut. Changing transcript text does not synthesize speech. Review flags seek to the first suspect frame.

MCP delivery accepts `profile` values `web` (default H.264/AAC), `prores` (ProRes 422 HQ) and `dnxhr` (DNxHR HQX). MOV outputs use PCM. Master deliveries use 16-bit Blender PNGs, ProRes 4444 intermediates for Blender and HyperFrames MOV output, and a 10-bit 4:2:2 composition path. Source footage and Manim may have lower precision. Run `npm run verify:board` for API and codec checks.

## 6 · Advanced workflows

- `helpers.performance.perform` keys existing rig bones and facial shape keys. `speak` approximates jaw motion from word times and inserts blinks. It needs compatible shape names. `lathe` generates rotational props locally. `bake_rigid` configures substeps and solver iterations and locks a rigid body point cache. Use `scripts/verify-production.py` in Blender for a smoke test.
- For independent shots on two machines, sync identical trusted projects, tools and assets. Mount a trusted writable shared folder on both. Run `npm run farm -- SLUG SHARE 1 2` on one machine and `npm run farm -- SLUG SHARE 2 2` on the other. After both finish, run `npm run farm -- SLUG SHARE assemble` on the coordinator. Each worker renders its assigned draft clips. The coordinator recomputes cache keys and renders misses. Texture graphs stay on the coordinator. No network service or credentials are installed.
- Run `npm run series -- SOURCE episodes.json` with the array below. The source needs a story. Each new project inherits assets, takes and direction, with a fresh stage and localized WebVTT. Provide translated strings for each nonempty line. Unknown translations stop generation. New voice tracks require approval and recording. Source paths should be relative to shots or assets.

```json
[{"slug":"episode_fr","title":"Le cadran","locale":"fr","translations":{"Watch the dial.":"Regardez le cadran."}}]
```

For automatic translation, set each episode’s `model` field to a local bilingual Transformers model folder (safetensors). Run `python scripts/localize.py projects/SOURCE/story.json episodes.json translated.json`. Review the generated strings before running `npm run series -- SOURCE translated.json`. Existing translations take priority. Models are optional and never downloaded by this command.
