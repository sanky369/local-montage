# Local Montage production audit

Reviewed main at `120005e` on Windows. The findings and recommendations below describe that baseline. This implementation record supersedes the baseline where they differ.

## Implementation record

See [linked editing and release workflow](LINKED_EDITING.md) for the authoring contract and runnable tests.

| Area | Implemented in the pipeline | Limits and follow-up |
|---|---|---|
| Resolved edit | Script, line and word IDs, measured audio, frame anchors, sample positions, captions, chapters, shot-local animation events, calculation checks and Studio review | Opt-in, one recording per linked shot. Continuous recordings and legacy cues keep absolute timing. The director decides how to handle an orphaned transition |
| Three critical fixes | Preserved design coordinates during delivery, resolved story order for duration validation, shared draft approval record and worker slot | Approval is an operator attestation. It does not independently verify identity |
| Agent operations | Project doctor, revision checks, replay receipts, reversible edits, proposed drafts, durable queue and recovery, Manim preview, source-linked QA, phone and audio monitoring, decoded frame comparison | Proposed edits reuse the shot cache and compose a full draft. Range extraction uses a rendered cut. Corrections and publishing remain explicit |
| 2D and Blender | Seekable motion, chart axes, gesture and gaze, dialogue adapters, cutaway and assembly rigs, first-hit depth and masks, tracked overlays and continuity checks | Sampled opaque geometry can miss small subjects, transparent surfaces and render-only effects. Continuity uses declared states. Evaluate acting and cross-platform visual parity separately |
| Quality and mastering | Proxy checks for holds, opening, label contrast and subject motion, alignment and silence checks, mix metering, higher-precision masters, floating-point stems, narrower helper invalidation and opt-in overlay concurrency | Region checks depend on authored boxes. Manim and source footage may limit precision. Reading quality needs human review. Concurrent overlays remain opt-in |
| Teaching and distribution | Event-linked calculations, confidence and pronunciation fields, localized responsive variants, timed SRT/VTT, captioned exports, credits, cover pairs, retention exports and optional YouTube reports | Translation, layout design, factual review, rights, experiments and approvals require editorial input. The channel adapter used a mock report. No live publication |

Windows checks used actual speech excerpts and decoded media for the 1.5 s edit, a 3840×2160 overlay and reordered fade fixture, and a Blender-to-1080p end-to-end run. All four existing project layouts retained their timings. Short HyperFrames, Blender with tracked HTML, and Manim fixtures each rendered in landscape and portrait. These are engineering fixtures, not finished episodes. The verification boundary at the end of this document describes the earlier audit only.

### Acceptance evidence and open evaluation

- `verify:linked -- --animated` checks timing, unchanged animation reuse, delivery framing and reordered fades. `verify:agent` exercises proposed drafts, request replay, restore planning, queued snapshots, phone monitoring, cut comparison, approved clean and captioned packaging, and overlap attribution.
- `verify:formats` renders three short renderer examples in two orientations. Its moving plate must hide the tracked part before revealing it. `verify:variant` substitutes a longer Spanish label, shifts the reveal using a timed marker recording and validates editable mouth poses. It does not assess translation performance or spoken Spanish. `verify:quality` checks Japanese captions, ratios and a simulated analytics response alongside media defects.
- `verify:overlays` compared two cold-cache HTML overlays on Windows. Serial took 50.279 s and two workers took 44.772 s. All 24 decoded frames matched. Sampled system free memory fell by 504 and 545 MiB respectively. This single run measures system-wide change, not peak private renderer memory. `python scripts/verify-worker.py` checks dynamic import fallback, terrain reachability and valid, partial and wrong-size checkpoint files.
- The compatibility workflow runs portable checks on Windows and macOS for pull requests or manual dispatch. Local results do not establish Mac parity. Review fonts, device output, actual language performance, long renders, checkpoint recovery after hardware interruption, and simultaneous overlay memory use on target hardware.
- Open evaluation includes a matched OpenMontage lesson, registry component licensing and quality, live Rhubarb versus hand animation, authenticated provider data, original audience experiments and comprehension. No editorial success, concurrency gain or audience outcome is inferred from passing software tests.

## The decision

Keep Blender, HyperFrames, Manim, FFmpeg, Git cuts and Review Studio. Invest first in a shared edit model that can answer **what should the viewer understand here, when should they see it, and how do we know the edit worked?** Today the agent often has to recover those answers from Python, HTML, spoken words and separate timestamps. A change to one can silently invalidate the others.

**First acceptance test from the Claude Opus review.** Replace one approved narration line with a recording 1.5 seconds longer at 24 fps. In a fixture with no spare hold, subsequent speech and attached visuals should move 36 frames. Recompute the word timings inside the changed line, regenerate captions and chapters, preserve absolute cues and flag collisions with locks. Compare the result against the previous draft. Unchanged shot-local frames should remain cached. Require fresh approval before delivery.

Then move the worked example earlier, change one input and prove the answer, timing and framing still hold in landscape and portrait. The two audits converge on timing, overlay scaling and approval. The second review drew on the first for two of those findings, so the evidence below distinguishes measurements from code inspection.

## Evidence from this checkout

| Local working project | Base shots | HyperFrames overlays | File-based voice clips | story.json | Cut length | Seconds per shot¹ | First voice clip |
|---|---:|---:|---:|---|---:|---:|---:|
| ink_network | 12 Blender | 0 | 1 | yes | 139.63 s | 11.64 | 0.375 s |
| linear_algebra | 13 Blender | 13 | 13 | no | 305.25 s | 23.48 | 3.2 s |
| moon_phases | 5 Blender | 5 | 0 | no | 30 s | 6.00 | — |
| qft_explained | 9 Blender | 9 | 9 | no | 186 s | 20.67 | 3.2 s |

¹ All four working timelines are 1920×1080. Values use computeTimelineLayout duration divided by base shot count, including the effect of transitions. Voice starts are scheduled file positions. Speech onset within the file may differ. A long shot may contain many reveals. Measure the interval between meaningful changes before recommending faster cutting.

These are local examples, not a representative benchmark. All 39 base shots use Blender. The 27 HTML overlays show a useful hybrid workflow. This sample gives little evidence about sustained 2D storytelling, character performance, Manim-led films or alternate aspect ratios. Support both legacy timeline-only projects and richer stories. A migration that silently changes playback would affect three of these four projects.

I inspected all three sheets from ink_network draft `78b08dfc` (3,351 frames at 24 fps, about 140 seconds). The report returned zero findings. The repeated seven, paper background, restrained accents and progression from pixel to prediction make the argument easy to follow. The recurring header, ruler and footer also compete for space with the 49-cell map and ten-column probability chart at small sizes. This is a phone-readability hypothesis to test at playback size. Thumbnails alone cannot establish legibility or pacing.

The working story contains 73 beats and no declared entities. Its shot 5 actions include “Try”, “One” and “Half”. The animation in `assets/s05_sum.py` uses word indices like `f(121)` and handwritten operands, results and total. Shot 12 already reads probability from experiment data. Extend that pattern to the worked arithmetic. If the second weight changes, the animation, highlighted term, spoken result and recap should all change together or fail validation. An agent should be able to select “the negative contribution” without interpreting mesh names.

### Additional evidence from the second review

**Motion.** I decoded the luma plane of every frame in the existing 1080p ink_network delivery `78b08dfc`. Across 3,350 adjacent frame pairs at 24 fps, the result depends strongly on the definition of change.

| Criterion across 1920×1080 luma samples | Pairs | Share | Longest continuous run |
|---|---:|---:|---:|
| All luma values identical | 289 | 8.6% | 0.08 s |
| No pixel changed by 8 or more 8-bit levels | 1,189 | 35.5% | 2.46 s |
| Fewer than 0.1% of pixels changed by 8 or more levels | 2,418 | 72.2% | 9.75 s |

These are nested criteria. They ignore chroma, and encoding noise can change luma. The supplied audit's 28% stillness estimate lacks a matching threshold. Use the runs to select review windows, then inspect the intended subject, captions and narration together. A dot crossing a graph can carry the entire explanation. A moving background can hide a stalled lesson. Score change within the intended subject separately and allow authored reading holds.

**Contrast.** I inspected linear_algebra `4b6896f8/strip_02.png` and qft_explained `cd0d0ed2/strip_03.png`. Bright grids run behind the lower captions in both. The overlay generators already provide shadows. Sample the composite under each glyph through the full caption interval, including moving highlights. Compare a local scrim, relocated caption or dimmed grid at phone size. Check that the repair leaves the data visible. A transparent HTML layer alone cannot predict this problem.

**Repeated production work.** Counting physical lines through the last nonblank line in project-root `build.py`, `check.ts` and direct `tools/*.py` files produced 77 lines for ink_network, 1,579 for linear_algebra and 490 for qft_explained. That is 2,146 lines across those three, plus 138 in moon_phases. This inventory includes unique teaching and creative work. Extract repeated timing, overlay scaffolding, contact sheets and final checks first. Keep episode-specific experiments and art direction local. Replace the fragile global word indices in ink_network's build script with stable phrase IDs and occurrence checks.

**Audio.** FFmpeg EBU R128 analysis of five existing 1080p files measured −16.1 LUFS integrated for ink_network, −15.8 for both linear_algebra and qft_explained, and −15.5 for both moon_phases exports. Retain the current −16 LUFS mix target as a starting point. Compare intelligibility, true peaks and playback across devices before changing it. The measurements give no reason to impose a universal −14 LUFS target.

## Highest-risk findings

### 1. Editing picture can break meaning and invalidate a correct delivery

[planStory](packages/shared/src/story.ts#L30) returns selected video takes and warnings. [runCut](packages/compositor/src/pipeline.ts#L435) replaces only video and drops those warnings. Overlay times, audio starts and cues remain absolute. [Delivery](packages/compositor/src/pipeline.ts#L788) validates duration against its separately parsed timeline. [Version blame](packages/compositor/src/versioning.ts#L400) already applies story order.

**Reproduced with the built packages.** Construct A for 3 s, B for 4 s with a 1 s incoming fade, and B's title and voice at 2 s. Reverse newStory(t).shots and feed planStory's video into computeTimelineLayout. B moved from 2 s to 0 s, the cut grew from 6 s to 7 s, title and voice stayed at 2 s and warnings were empty. The fade became inactive on the first clip. The resulting one-second discrepancy exceeds the delivery tolerance at 24 fps. That last failure is inferred from code, not a completed delivery run.

**Fix first.** Resolve one immutable, frame-indexed edit before rendering. Support absolute program time, shot-relative time and word-relative time explicitly. Keep continuous narration fixed unless an editor supplies audio regions and approves the speech edit. Require a decision for orphaned transitions and ambiguous legacy cues. Feed the same intervals into the queue, renderer, Studio, captions, blame and final validator. Preserve audio sample times alongside frame positions.

**Test** reorder, trim, alternate take, overlap and replace narration. Every attached event follows its anchor to within one frame. Absolute events stay fixed. Removing a referenced word produces an actionable conflict. The final expected duration comes from the resolved edit.

### 2. A larger export can change the approved composition

[deliverCut](packages/compositor/src/pipeline.ts#L790) overwrites project dimensions before [composition](packages/compositor/src/pipeline.ts#L634) uses them as design dimensions. [FFmpeg](packages/compositor/src/ffmpeg.ts#L536) scales native overlays and margins by output divided by design size. The draft path preserves this distinction. Delivery loses it.

**Measured with FFmpeg.** On a 640×360 output, a 50×30 native logo at `W-w-20` authored for 320×180 rendered 100 px wide with a 40 px right margin when the design was retained. Passing 640×360 as design gave 50 px and 20 px. This isolates the scaling calculation at the same 2× ratio as 1080p to UHD. It was not a 4K render.

**Fix** separate design canvas, rendering dimensions and output framing. Make physical-pixel sizing an explicit option. Test normalized bounds for logos, numeric offsets, expressions and full-frame alpha at draft, HD and UHD. Add a second test for actual portrait re-layout. A scaled wide graphic cannot establish that a portrait edit works.

### 3. Render approval and snapshot identity differ across entry points

[Queued jobs](scripts/jobs.ts#L54) record a draft hash and chosen resolution and render a frozen snapshot. [Direct MCP delivery](packages/mcp-server/src/tools/render.ts#L153) normally checks for a draft or final manifest. A manifest proves rendering, while human approval is procedural there. Direct [runCut](packages/compositor/src/pipeline.ts#L664) commits after rendering via [commitCut](packages/compositor/src/versioning.ts#L175). An edit during a long render could put newer source under an older picture. The CLI's GPU slot also relies on direct callers staying out of its way.

**Fix** put MCP, CLI and Studio behind the same job service. Freeze input once, lock the worker, publish immutable artifacts and persist the user's approval of the exact draft and chosen resolution. Include format, locale and profile in the delivery record. Preserve the existing sample, voice, draft and resolution decisions. Keep explicit exceptions visible and attributable. A narrative change invalidates affected approvals. A retry of identical input should reuse work.

**Test** edit a file mid-render, request a simultaneous still, restart the worker, retry the same request and attempt delivery at a different resolution. Verify snapshot identity, scheduling, no duplicate work and a clear approval mismatch.

### 4. The agent can produce a technically valid, educationally wrong film

[Draft review](packages/compositor/src/review.ts#L11) decodes downscaled frames and detects near-black, near-white, abrupt changes and missing shots. It samples three moments per shot. [Delivery validation](packages/compositor/src/pipeline.ts#L817) checks stream properties. Neither establishes that the correct graph, word, equation or voice is present at the intended moment. [Audio mixing](packages/compositor/src/ffmpeg.ts#L650) pads and trims the mix, so an audio stream can exist while a closing phrase is missing.

**Fix** divide checks into deterministic errors, advisory warnings and human judgments. Block on missing inputs, impossible ranges, unapproved voice substitutions, truncated required speech and failed numeric assertions. Warn on text collisions, weak contrast, excessive reading load, prolonged stillness or a reveal ahead of its cue. Let the director mark deliberate holds, darkness and creative offsets. Human review decides clarity, taste and emotional impact.

**Test** inject a wrong sign, hidden label, wrong unit, missing font, silent voice stem, clipped last word and a deliberate hold. Return frame range, entity, expected versus actual value, crop, likely source and smallest repair. Verify the hold can be accepted without disabling other checks.

## A practical agent interface

Use the existing project files as authoring inputs. Generate a versioned resolved edit with a source map. Keep computed data out of manually edited files. Start with a thin typed API over the current tools and scripts. [MCP registration](packages/mcp-server/src/server.ts) currently covers projects, inspection, rendering, notes, versions, templates and audio. Jobs, series and farm operations have separate CLI workflows.

| Proposed operation | Useful response |
|---|---|
| project_status | Revision, tool versions, available renderers, missing assets, outstanding decisions, open notes and next valid actions |
| plan_edit | Dry-run a typed change against an expected revision. Return changed beats, affected clips, shifted events, stale approvals, estimated cost and cache misses with reasons |
| apply_edit | Atomic patch with revision check, reversible diff and request ID. Reuse Studio's conflict handling |
| preview_range | A short synchronized proxy around a beat, handles on both sides, phone view, stills and frame metadata |
| job_submit / job_status / job_control | Durable ID, stage, progress, ETA range, checkpoint, logs and structured recovery instructions |
| review_cut | Findings tied to exact cut, beat, entity and source. Return concise summaries with paths to evidence |
| compare_cuts | Aligned before/after video and audio, changed frames, unchanged-shot checks and note-resolution evidence |
| package_release | Approved variant, subtitles, chapters, credits, cover candidates, source record and QC report. Publishing stays separate |

For example, give shot 5 a stable beat ID `negative_term`, a narration anchor `half_times_negative_two`, an entity `row_2.product`, inputs `[0.5,-2]`, and an expected value computed from those inputs. A request to “hold the negative result for eight more frames” should preview the timing impact on the bias reveal, narration and following cut before writing. If the agent cannot satisfy both the hold and a locked voice cue, return that precise conflict.

The agent may plan and critique. Deterministic code owns arithmetic, layout, timing, dependencies and rendering. Keep Python, HTML and Manim as escape hatches with declared inputs, semantic IDs and output bounds. Avoid a new universal animation language.

## What to reuse before building

| Opportunity | Recommendation | Proof required |
|---|---|---|
| Existing production tools | Surface [jobs, story, camera direction and performance](PRODUCTION.md) in the [directing skill](skills/local-montage/SKILL.md). It currently directs agents toward a background shell render and omits those entry points. Add a capability inventory to MCP. | A new agent can discover the queue, inspect a story and resume a draft from the documented workflow without colliding with a still request. |
| HyperFrames 0.9.104 | Local CLI help exposes catalog, validate, measure, audio, beats, grade-compare and local TTS. Start with read-only measurement and validation adapters. Pilot one chart or callout from the registry before writing an equivalent. | Record version, licenses, model/download requirements, offline behavior and machine-readable output. Test known defects on a rendered fixture. A command listing does not establish installed assets or dependable results. |
| Speech alignment | [Current TTS](packages/compositor/src/audio.ts#L258) uses the standard endpoint. When ElevenLabs is selected, evaluate [speech with timing](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps). Save original and normalized alignment alongside the approved audio hash. Keep transcription for uploaded recordings and other providers. | Map characters to stable words and phrases. Test repeated words, abbreviations, decimals, punctuation and a translated line. Invalidate alignment after trims or speed changes. |
| Character dialogue | Pilot [Rhubarb Lip Sync](https://github.com/DanielSWolf/rhubarb-lip-sync) on one 2D rig. Map timed mouth shapes to named poses. Test an optional Blender shape-key adapter later. | Compare against the existing jaw pulses on fast speech, pauses and a second language. Keep manual pose overrides and inspect sync after retiming. |
| Workflow comparison | [OpenMontage](https://github.com/OpenMontageInc/OpenMontage) documents research-assisted explainers, timed captions and vertical reframing. Benchmark one identical lesson brief across those steps while preserving Local Montage's Blender and Manim strengths. | Compare correction time, timing errors, editability and teaching accuracy. README claims alone do not establish comparative quality. |

## Creative capabilities to build

### 2D motion and illustration

1. **Make 2D a complete production path.** The [playbook](skills/local-montage/SKILL.md) asks for a Blender still even when the work is HTML or Manim. Accept a representative style frame and motion sample from the actual renderer, with the same approval sequence. Add Manim frame inspection alongside [HyperFrames inspection](packages/mcp-server/src/tools/inspect.ts#L145). Test scrubbing forward, backward and directly to a beat.
2. **Build a small reusable motion library.** Start with measured type and line wrapping, SVG path drawing, graph axes with units, number interpolation, anchored callouts, masks, object-to-object transforms and emphasis states. Give each component enter, hold, change and exit behavior. Export bounds and visible text at sampled times. Keep narrative elements identifiable across shots so a highlighted pixel can become the same term in a sum.
3. **Add characters only when the format needs them.** Use layered vector cutouts with named pivots, constraints, poses, expression swaps and mouth shapes. Test anticipation, follow-through, contact and gaze with a short dialogue scene. Keep frame-by-frame illustration available as an imported image sequence. Generic tweening alone will limit acting quality.
4. **Budget preview work.** [Manim](packages/compositor/src/manim.ts) halves each dimension even for a UHD source, yielding 1920×1080 before a 640×360 draft. [HyperFrames](packages/compositor/src/pipeline.ts#L343) passes draft quality without a general proxy dimension. Profile capture, encoding and composition separately. Implement renderer-specific proxies with unchanged text wrapping, then verify alpha edges over black, white and a colored background.

### Blender motion and hybrid shots

1. Extend existing [camera direction](packages/blender-worker/helpers/direction.py), [production](packages/blender-worker/helpers/production.py) and [performance helpers](packages/blender-worker/helpers/performance.py) with reusable rigs for exploded views, assemblies, orbit-to-detail moves, cutaways and labeled mechanisms. Each rig exposes subject anchors, allowed camera range, focus target and motion limits.
2. Export per-frame projected anchors, depth and visibility. Drive HTML leaders, focus masks and labels from them. A bounding box cannot establish visibility behind a foreground object. Test a moving camera with an occluded part, crossing leaders and an upright phone layout. Let the director choose whether a hidden label fades or moves.
3. Build a continuity check across edits for screen direction, eyeline, apparent size, object state and lighting. Review low-cost motion previews before spending on materials and samples. For speaking characters, replace word-length jaw pulses with aligned phonemes, blended visemes, gaze targets and separately editable acting beats.
4. Keep fast web proxies. Add a high-fidelity path only for masters that need it. [PNG encoding and the base FFmpeg graph](packages/compositor/src/ffmpeg.ts#L473) currently pass through lossy or 8-bit 4:2:0 stages before the 10-bit MOV encode. Preserve high-precision frames and alpha through compositing, document color transforms and compare fine colored type, gradients and edges against source frames. Offer depth, masks and separate audio stems for finishing.

### Teaching, voice and sound

Build a claim register linking each substantive statement to a source, calculation or explicitly illustrative example. Record units, rounding, assumptions, simplifications and the beat that demonstrates it. Generate charts, on-screen numbers, narration values and answer keys from the same input. Add checks for misleading scales, changed denominators and diagrams that cease to match the explanation.

For each lesson, record a misconception, prediction prompt, demonstration and transfer question. In the seven example, ask whether a high score on one unseen digit establishes overall accuracy. Show one prediction and a separately measured held-out set only if the experiment supports it. A viewer who can explain the difference has learned more than one who remembers the largest percentage.

Store an approved script, pronunciations, audio hash, aligned words and confidence by locale. Surface script deviations and low-confidence names or equations. Derive phrase captions, selectable WebVTT/SRT and optional styled overlays from that alignment. [Series generation](scripts/series.ts#L27) currently generates shot-length VTT cues and removes voice tracks. Re-align translated narration and check labels inside HTML, Python and images too. Audition the mix on small speakers and in mono. Measure final loudness and peaks, voice audibility under music, silence and tail truncation. Reuse approved recordings and track rights and credits per asset.

### Reliability and portability

- **Narrow cache invalidation safely.** [The worker file list](packages/compositor/src/cache.ts#L53) includes every top-level helper Python file, and [the hash loop](packages/compositor/src/cache.ts#L207) includes the whole list for Blender scripts. Keep common runtime files global, track transitive helper imports and fall back to the whole set for dynamic imports. Test that a terrain-only change leaves an unrelated typography shot cached and invalidates every actual terrain consumer.
- **Overlap independent work only after profiling.** [The overlay loop](packages/compositor/src/pipeline.ts#L510) awaits each render after base shots. Benchmark serial versus bounded concurrent HTML/Manim rendering using the same hybrid cut. Preserve output order, deduplicate identical keys, respect texture dependencies and retain one Blender worker slot. Compare wall time, peak RAM and frame equality before enabling concurrency by default.

- Move ID, dependency, range, supported-renderer and media checks into one shared validator. [Timeline writes](packages/mcp-server/src/tools/project.ts#L359) reject duplicate video IDs, while the [schema](packages/shared/src/schemas.ts#L223) alone allows them. In an isolated project, feed duplicate video and overlay IDs through each entry point and require the same error before any render.
- Extend the existing [cache key](packages/compositor/src/cache.ts#L171) with effective renderer settings and tool versions, resolved fonts, external asset digests and the specific beat inputs used. Pin local JS and font assets. The [Graphic Laboratory helper](templates/graphic_laboratory/assets/lab.py#L78) can fall back to a default font. Report substitutions before approval. Test Windows and macOS against matched reference frames with tolerances.
- Add a project doctor that reports missing dependencies, untracked inputs, locale support, available disk and planned GPU use without running shot code. Run only trusted scripts. Keep worker isolation and resource limits separate from creative tools.
- Preserve [checkpoint recovery](packages/blender-worker/checkpoints.py). Measure time to first useful preview, rerendered seconds per edit, cache misses, failed retries and cost per approved minute. Optimize the slowest observed stage before expanding the [farm](scripts/farm.ts), which currently shards independent draft shots and leaves texture graphs to the coordinator.

## Distribution and feedback

Treat audience response as an experiment. There is no reliable virality guarantee or universal cut frequency.

**Topic selection and series originality.** Record the audience's question, likely misconception, available evidence and the original demonstration this episode contributes. Compare that contribution against recent episodes before reusing a template. [YouTube's monetization policy](https://support.google.com/youtube/answer/1311392?hl=en) addresses mass-produced and repetitive content. Keep the visual identity consistent while varying the substance and educational value.

**Opening experiment.** Both longer timelines schedule voice at 3.2 seconds. For linear_algebra, compare the existing opening with a first-frame transformation and a spoken prediction question about what happens to area. Keep the rest of the lesson constant. Check title-to-opening consistency, early retention and whether viewers can answer the question. Treat the delay as a testable choice.

**Before production**, write a specific audience promise and two honest ways to deliver it. For the network lesson, compare the existing “how does a grid become a seven?” opening with a prediction-first opening showing the same seven and the untrained model's top guess of 1. Ask what must change for it to see 7. Preserve the payoff and explain that the example is synthetic. Test comprehension and curiosity on rough cuts before investing in the finish.

**At packaging**, generate landscape, portrait and square layouts from shared beats. Give a vertical short its own question, demonstration and payoff. Replace the wide table with sequential rows and a persistent running sum. Reserve configurable space for captions and platform controls. Produce title and cover pairs, a clean master, captioned version, chapters, descriptions, sources and credits. Record the exact cut, cover, title, locale and experiment hypothesis.

**After publication**, start with an authorized analytics export. Match the published duration and version, then map retention buckets to overlapping beats by time, preserving uncertainty when a bucket spans multiple shots. [YouTube's retention dimension](https://developers.google.com/youtube/analytics/dimensions#elapsedVideoTimeRatio) and [metrics](https://developers.google.com/youtube/analytics/metrics#audienceWatchRatio) support this. Compare similar lengths, formats, traffic sources and audience cohorts. Track impressions and click-through where available, early retention, average percentage viewed, shares and a comprehension measure. Distinguish feed-based short performance from thumbnail-driven discovery.

[YouTube's retention guidance](https://support.google.com/youtube/answer/9314415?hl=en) describes the 30-second intro measure and why rewatch spikes can reflect interest or confusion. Treat a dip over a dense equation as a question to investigate. Compare a staged reveal against the original with a small viewer test, ask viewers to predict the result and log the outcome. Avoid automatically speeding up the explanation or changing the series template from one noisy observation.

## Delivery order and acceptance tests

| Order | Work package | Exit test |
|---|---|---|
| 1 | Shared resolved edit, design dimensions and validator | The 36-frame narration test and both reproductions pass. All four local timelines retain existing order and timing on import. Invalid IDs and missing anchors fail early |
| 2 | Frozen job service, durable approval, MCP status and directing guide | The same operation from CLI and MCP produces the same input identity and approval decision. Restart resumes valid frames. A new agent can discover the workflow |
| 3 | Beat editing, local preview and comparison | Change a term, retime its reveal, inspect the before/after with speech and prove unrelated shot caches survive |
| 4 | Three reference productions | A pure 2D narrative, a Blender mechanism with tracked HTML labels and a Manim worked lesson each pass landscape and portrait review |
| 5 | Evidence checks, localization and quality control | Fixture errors are detected. A longer translated sentence reflows and resynchronizes. A reviewer can inspect the exact flagged frame and hear the surrounding phrase |
| 6 | Release bundles and learning loop | A sample analytics import maps to the published edit, including overlaps. It produces a testable editorial suggestion with uncertainty |

Run cheap schema, timing and arithmetic tests on every change. Run short rendered fixtures for alpha, captions, overlays and audio on renderer changes. Schedule GPU, restart and cross-device comparisons separately. Track human review time, first-pass approval, comprehension and audience behavior independently. A faster render, a cleaner frame and a better lesson are different outcomes.

## Verification boundary

The follow-up comparison used the supplied Claude Opus audit, local timeline and script measurements, CLI help, two stored filmstrip frames, a full-resolution luma scan and five audio measurements. The other audit reports seven passing suites without identifying the complete set. That count is excluded from the independently verified results. The registry size, third-party tool performance and suggested integrations remain unverified. The existing precision concern is about intermediate formats. No BT.709 color-shift defect is established.

Passed locally on Windows using `npm run build`, `npm run verify:draft` and `npm run verify:board`. Draft verification detected the injected near-black frame 10 and abrupt change at frame 11. Board verification reported conflict and MOV profile checks passed. The two additional probes used the built story/layout functions and FFmpeg compositor with synthetic inputs. The visual review used existing contact sheets, not real-time playback. No full test suite, fresh Blender/Manim/HyperFrames production, macOS run, real UHD export, audience study or private channel analytics were performed. No production project was changed.
