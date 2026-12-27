# Linked editing and release workflow

Run `npm run build` before starting the MCP server. The current [directing playbook](skills/local-montage/SKILL.md) governs film production. Use trusted files. Local scripts execute as the current user. The application stores the operator's confirmation of review. It cannot independently authenticate who was in the room.

## One edit across renderers

A timeline without `script` keeps its absolute timing. To opt in, put this object under `timeline.json` → `script`. Replace the illustrative file, digest and word times with values measured from approved media. This fragment assumes a video shot named `sum` and an existing overlay named `result`.

```json
{
  "version": 1,
  "locale": "en",
  "lines": [{
    "id": "answer",
    "shot": "sum",
    "text": "Minus one.",
    "chapter": "The negative contribution",
    "filePath": "assets/vo/answer.wav",
    "durationSec": 1.5,
    "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
    "leadFrames": 3,
    "tailFrames": 6,
    "fit": "exact",
    "words": [
      {"id":"sign","word":"Minus","start":0.1,"end":0.48},
      {"id":"value","word":"one.","start":0.5,"end":1.12}
    ]
  }],
  "bindings": [
    {"track":"event","id":"highlight","anchor":{"kind":"word","line":"answer","word":"sign"}},
    {"track":"overlay","id":"result","anchor":{"kind":"word","line":"answer","word":"value"},"offsetFrames":2}
  ],
  "claims": [{
    "id":"product","shot":"sum","source":"Worked arithmetic","statement":"Half times negative two is negative one.",
    "calculation":{"op":"product","inputs":[0.5,-2],"expected":-1}
  }],
  "reviewRegions": [
    {"shot":"sum","entity":"result","kind":"label","box":[0.4,0.3,0.2,0.15],"first":18}
  ],
  "credits": ["Arithmetic demonstration by the studio"]
}
```

1. Obtain duration and SHA-256 from `recording_info`. Use `audio_transcribe` for word intervals, or request `timing:true` when synthesizing an approved ElevenLabs voice. That option returns a sidecar with original and normalized character alignment. Check pronunciations and assign stable word IDs before editing. Repeated words need distinct IDs. Copy approved audio into project Git. Remove duplicate legacy voice entries for converted shots.
2. One recording may drive each shot. `extend` keeps at least the authored duration. `exact` uses the measured recording rounded up to frames plus handles. `locked` rejects overruns. Add enough lead and tail frames to avoid overlapping speech in dissolves. Continuous narration stays on an absolute track until separately segmented. Scene scripts must implement the new length, including holds for HTML or footage.
3. Bind existing `audio`, `cue` or `overlay` IDs, or create `chapter` and `event` entries. Use a word anchor (optional edge `end`), a shot anchor such as `{"kind":"shot","shot":"sum"}`, or an absolute frame. Signed offsets are measured in frames. A `lockFrame` requires the resulting program frame to match exactly. Unbound tracks remain absolute. Give an overlay that must cover a shot an end as well: `"until":{"kind":"shot","shot":"sum"}` ends it with the shot, a word ends it with that word, and `untilOffsetFrames` shifts it. Its length then follows the narration, and its last frame is held when the source is shorter. Without `until` an overlay keeps its authored length, and `project_status` warns when it stops covering its shot. Local animation events need an owner. Missing words, overlapping linked voices and out-of-range bindings stop the cut.
4. Use `project_status`, then `plan_edit` and `apply_edit` with the same revision and change. For example, send `{"kind":"offset","track":"event","id":"highlight","frames":8}` as the change. A line change supplies the entire replacement line. A script change supplies the entire script. Duration changes use shot ID and frames. The preview describes local timing inputs, not a prediction of all file cache hits. A backup is returned on application. Reload after revision conflicts.
5. In Blender, use `helpers.staging.event(MONTAGE_PARAMS, "highlight")` for one-based frames. Manim can read `json.loads(os.environ.get("MONTAGE_EVENTS","[]"))`. HyperFrames receives `window.MONTAGE.events` in a staged copy of the composition. Times count from the start of the scene, so they include `inSec` in a trimmed Blender or HyperFrames shot. An overlay receives the events of the shots beneath it while it is visible, counted from its own start. HyperFrames can only load files inside the composition folder. A `../` path that leaves it stops the render, so copy shared files in. Use an explicit shot ID for stills. Preview scripts should provide their own defaults when opened outside the compositor.
6. The resolved `edit.json` records source paths, global frames, local events, sample positions, phrase captions and chapter positions. Cuts put it beside the MP4. Deliveries write it under `<video>.assets/` alongside SRT, VTT and chapters for linked scripts and EBU R128 measurements when audio was mixed. The timeline is authoritative for linked narration. Story transcript draft fields remain editable notes.

## Directing and quality checks

- Copy [motion.js](packs/motion.js) beside a GSAP composition. `const m=MontageMotion(tl)` exposes event lookup, enter/exit, stroke drawing, number interpolation, text fit, bars, poses, mouth shape switches and element bounds. Reflow the layout for each aspect. For tracked labels, set the overlay's `follow` to `{"shot":"mechanism","entity":"core"}`, register the entity in the story or set Blender's `montage_id` and call `m.follow('#label', dx, dy)`. Use absolute positioning at the composition origin. These are projected boxes. Inspect occlusion manually.
- [Blender staging](packages/blender-worker/helpers/staging.py) adds an eased orbit, assembly separation and Rhubarb mouth cue mapping. Supply a compatible rig and a reviewed mapping from cue symbols to shape keys. `manim_preview` returns a proxy and up to six selected zero-based frames.
- Arithmetic checks support sum, mean and product with explicit tolerances. Add an optional lesson with question, misconception, demonstration and transfer. Check source accuracy and whether the visual actually shows the registered values. The arithmetic check cannot read an arbitrary rendered equation.
- Review regions use normalized top-left x, y, width, height and inclusive shot-local frame limits. Label contrast first compares the darkest and brightest proxy pixels. For lettering in an overlay it also compares the glyphs with the picture directly around them, at three moments of the region, so bright text over a bright grid is reported. Lettering drawn inside the shot itself only gets the first check. Inspect it by eye. Subject regions flag long periods of negligible local change. Hold regions suppress general low-motion warnings. Review reading load and opening advisories alongside the original defect scan. Use `review_cut` and the Studio storyboard to seek suspected ranges.
- `preview_range` extracts a segment of a rendered cut, with optional shot-relative start. `compare_cuts` synchronizes two rendered shots from their first frame, stopping at the shorter duration, with separate audio channels. Inspect both tails when the lengths differ.
- Default overlay execution is serial. Set `MONTAGE_OVERLAY_WORKERS=2` only after measuring available memory. Two distinct source paths can run concurrently. HyperFrames may also serialize its own processes.

## Render and publish locally

For a separate short or aspect variant, run `npm run variant -- SOURCE recipe.json`. For example, a recipe can select the question and demonstration.

```json
{
  "slug":"short_answer","title":"Why does the sign change?","aspect":"9:16",
  "shots":["question","sum"],
  "promise":"Predict the sign before the answer appears.",
  "opening":"Which term changes direction?",
  "payoff":"The negative weight reverses the contribution.",
  "sources":{"overlay_result":"shots/result_portrait"},
  "keepAbsolute":["audio/bed"]
}
```

Use `video_ID` and `overlay_ID` keys to select authored sources under shots or assets. For an aspect change supply alternate HyperFrames compositions or explicitly opt into responsive markup as described below. Review Blender framing, Manim typography and every native overlay position in a fresh draft. With a shot selection only bound items and entries listed in keepAbsolute survive. A recipe may supply a replacement script for approved localized speech. Use `npm run series` for translation drafts without a new recording. No approvals carry over.

`hyperframes_inspect` accepts validate for a composition directory or probe, cuts and audio for a media file. Inspect a returned report with its passed flag. MOV delivery assets include floating-point voice, music and SFX stems for the roles present. They contain timing, gain and fades before sidechain compression and loudness normalization.

Use `job_submit` with just the slug for a frozen draft. Query `job_status` with action list, status, logs or estimate. Use `job_control` to pause, resume, cancel or retry by ID. Control takes effect between stages. See [CLI equivalents](PRODUCTION.md). Other renders and stills respect the same slot.

Review the draft and record actual user confirmation via `draft_approve` with slug, cutHash, resolution, profile and userConfirmed. Resolutions are 1080p or 4k. Profiles are web, prores and dnxhr. Queue the same selection under `delivery` in `job_submit`. Each resolution and profile has its own approval, so approving 4K keeps an earlier 1080p approval. `deliver` uses only the selected snapshot even if a later edit exists. `cut` in final mode additionally requires matching project files and a supported native size.

Pass a delivery filename relative to deliveries, title and experiment hypothesis to `package_release`. Review the bundle for credits and private technical metadata before sharing externally. It contains the master, metadata, source references, draft QA and preview cover candidates. No upload occurs. Use `retention_import` with the release directory name, published duration and ordered fractional buckets such as `[{"from":0,"to":0.1,"ratio":0.92}]`. Compare only matched audience cohorts. A dip is a prompt to investigate.

## Editing and review controls

Pass the same slug, revision and change to `plan_edit`, `preview_edit` and `apply_edit`. Preview executes trusted project code against the proposed timing, reuses the shot cache and returns an uncommitted draft and review. It leaves the timeline alone. Use a UUID requestId on apply. Replaying a completed request returns the original result. To restore, plan `{"kind":"restore","backupRevision":"<revision before edit>"}` against the current revision. Backups cover timeline.json only. A working draft cannot authorize delivery.

Use `review_cut.evidence` to find the source and arguments for `preview_range`. Add `handlesSec`, `phone:true` and `monitor:"speaker"` or `"mono"`. The speaker simulation band-limits a mono mix. Inspect on a physical phone too. `compare_cuts.changedRanges` uses zero-based shot-local frame pairs with exclusive ends. Decoded differences include compression noise. The A/B movie ends at the shorter shot. Check the separate ranges for extra frames.

## Production options

- A calculation may use `op:"ratio"` with two inputs, nonzero denominator and optional decimals. A claim with an event ID exposes its computed answer under the matching local event's `values[claimId]` with units. Use this in all three renderers. Review source, assumptions and narration independently. Words can carry pronunciation and confidence. Values below 0.8 trigger review.
- The optional script continuity array compares adjacent entries by shot and entity for direction, eyeline, state, light and apparent size. Mark deliberate changes with intentional. These are authored references.
- For tracked meshes set `obj["montage_id"]="core"` and `scene["montage_mask_width"]=96`. Use `follow:{"shot":"demo","entity":"core","mask":true}` on a HyperFrames overlay. Each entry in `window.MONTAGE.masks` holds rows of runs containing count, entity ID and camera depth in thousandths of a Blender unit. Background uses null and other meshes use the empty string. Use `focusMask(canvas,rows,"core")` and `follow` from packs/motion.js. Budget ray casts by reducing the width. Visibility uses the evaluated viewport mesh and skips objects that do not render. An object hidden in the viewport but visible in the render is missed. The edit directory stores masks by zero-based shot order.
- Use `npm run dialogue -- SLUG LINE [manual.json]` to generate or validate a Rhubarb mouthCues file. The optional executable comes from RHUBARB_BIN or PATH. Supply WAV or Ogg input when using the recognizer. Pass the generated poses to mouth or visemes and apply the recording's lead frames once. Keep the cue file in shot dependencies.
- For adaptive HTML, list keys like `"responsive":["video_card"]` in the variant recipe and supply `"labels":{"sum":"La suma"}`. Mark the composition with data-montage-responsive, quoted numeric data-width and data-height, responsive CSS, and text placeholders such as `{{label:sum}}`. Only use these placeholders in text nodes. Inspect every label, safe area, font, Python graphic and image. A new language still needs checked narration and alignment.
- Supply `captioned:true` to package_release for an H.264 copy with embedded phrase captions alongside the clean master. Requires FFmpeg with libass. An optional pairs array links titles to zero-based cover indices. Record the cohort and hypothesis. Inspect covers and subtitles before sharing.
- For a requested [YouTube Analytics report](https://developers.google.com/youtube/analytics/reference/reports/query), set YOUTUBE_ANALYTICS_TOKEN in the trusted server environment and pass youtube with videoId, startDate and endDate instead of buckets. Never paste tokens into a project. Confirm the channel video and local release correspond. The importer checks the local media digest and supplied duration but cannot prove remote content identity. Only compare matched traffic sources, audiences and formats.

## Verification

- `npm run verify:variant` checks Spanish responsive markup, timing, source preservation and a manual dialogue export.

- `npm run verify:linked` tests a 1.5-second recording replacement, locked and missing anchors, approvals and a real UHD delivery. Local arithmetic speech excerpts are used when available. Other checkouts use generated timing markers. Append `-- --animated` to exercise a real Blender shot cache hit.
- `npm run verify:edit` checks overlay ends, event times, captions, word splitting and the render lock without rendering. `npm run verify:composite` renders one draft to check overlay events, trimmed shots, generated textures and approvals.
- `npm run verify:quality` checks alignment, silent and stale speech rejection, composited master output, stem length, contrast, subject motion and intentional holds.
- `npm run verify:agent` exercises the MCP edit, snapshot queue, review, release and retention workflow in a disposable project.
- `npm run verify:formats` renders short wide and tall fixtures for HTML, Blender with a tracked overlay, and Manim. The optional argument hyperframes, blender or manim limits the run. Inspect the sheets under the reported .tools directory.
- `npm run verify:overlays` compares decoded overlay frames, wall time and system memory pressure. `python scripts/verify-worker.py` tests helper dependencies and checkpoint recovery without a running Blender instance.
- Run the render suites sequentially. Direct concurrent renders deliberately report a busy slot.
