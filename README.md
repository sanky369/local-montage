# local-montage

A 100% local, agent-native 3D & motion video studio. Zero video diffusion models — every frame is programmed as real code in **Blender 5.3** (`EEVEE` raytracing / `CYCLES` OptiX/Metal, `AgX`, `Fog Glow`, real-world toolbox helpers), **HyperFrames** (HTML/CSS/GSAP + KaTeX), and **Manim** (3Blue1Brown-style math animation), compiled onto a multi-track **FFmpeg** timeline with AST-aware SHA-256 shot caching, a shared download cache (`.cache/downloads/`), Git-backed cut versioning, and a dark-mode **Browser Review Studio** with frame-pinned region notes.

## Demo

[![Everything is fields (Quantum Field Theory Explained)](https://img.youtube.com/vi/yys3caeuBt4/maxresdefault.jpg)](https://youtu.be/yys3caeuBt4)

[Watch "Everything is fields (Quantum Field Theory Explained)" on YouTube](https://youtu.be/yys3caeuBt4).

## Architecture

![local-montage Architecture](./local_montage_architecture_whiteboard.jpg)

## Prerequisites

- **Node.js 22+**
- **Blender 5.3** (or 4.2+; auto-discovered via `BLENDER_BIN` or `C:\Program Files\Blender Foundation\`)
- **FFmpeg & FFprobe** (auto-bootstrapped into `.tools/ffmpeg/` or via `FFMPEG_BIN` / `PATH`)
- **Git**

## Setup & Verification

```bash
npm install
npm run build
npm run doctor
```

### Optional extras

`npm run doctor` also reports optional tools that widen what films can show. `npm run doctor -- --fix` installs whichever are missing (about 0.5 GB in total, mostly the MakeHuman asset pack and Manim):

| Extra | Used by | What it adds |
|---|---|---|
| Camera Shakify (Blender extension) | `helpers.camera_fx` | Hand-held camera feel |
| Molecular Nodes (Blender extension) | `helpers.molecules` | Real proteins, DNA, molecules from the Protein Data Bank |
| MPFB + MakeHuman CC0 asset pack | `helpers.people` | Rigged, dressed human figures; Mixamo animations |
| BlenderGIS (add-on) | `bpy.ops.importgis.*` | GeoTIFF / shapefile / OSM file import |
| Manim (in `.tools/manim-venv`) | `"type": "manim"` clips | 3Blue1Brown-style math animation clips and overlays |
| Parakeet speech model | `audio_transcribe` | Word-level narration timings |
| KaTeX (npm) | `scripts/add-katex.ts` | Typeset equations in HyperFrames overlays |

No-install helpers: `helpers.polyhaven` (CC0 HDRIs, textures, models), `helpers.terrain` (real elevation, satellite imagery, OpenStreetMap buildings), `lookdev.add_cinematic_finish` (motion blur, glare, lens distortion, vignette). Their downloads go into a shared cache, `.cache/downloads/` (or `MONTAGE_DOWNLOAD_CACHE`), outside every project's Git. Each project tracks only `assets/downloads.json`, listing source, licence, SHA-256 and the credit line it must show. Manim's `MathTex` also needs LaTeX (`winget install MiKTeX.MiKTeX` on Windows, TeX Live or MacTeX on macOS, TeX Live on Linux), which the doctor reports but does not install.

Run the automated test suites:

```bash
npm run verify:blender     # Persistent warm Blender worker + introspection + error capture
npm run verify:compositor  # Mixed-engine cut + SHA-256 cache hit + AST asset invalidation
npm run verify:mcp         # MCP stdio & Streamable HTTP + inline PNG image blocks
npm run verify:studio      # Review Studio HTTP :4320 + FFmpeg region crops + notes_list
npm run verify:e2e         # Full end-to-end pipeline + deliver 1080p verification
npm run verify:cinema      # 6s 2-shot cinema film (HyperFrames textures, pencil stroke, wet asphalt EEVEE AgX Fog Glow)
```

## Running the Studio & MCP Server

> [!WARNING]
> **Only run projects you trust.** Shot scripts and Manim scenes are ordinary Python, and HyperFrames pages run JavaScript in a browser. Nothing is sandboxed: rendering a project can read, change or delete anything your user account can. Read the code in a project from someone else before you render it, and treat agent-written shots the same way.

- **Review Studio UI (`http://127.0.0.1:4320`):**
  ```bash
  npm run studio
  ```
- **MCP Server (stdio):**
  ```bash
  npm run mcp:stdio
  ```
- **MCP Server (Streamable HTTP at `http://127.0.0.1:4321/mcp`):**
  ```bash
  npm run mcp:http
  ```

## Connecting Your Coding Agent

Replace `/ABS/PATH/TO/local_montage` with your repository path (use forward slashes on Windows).

### Claude Code

```bash
claude mcp add --scope user local-montage -- node /ABS/PATH/TO/local_montage/packages/mcp-server/dist/index.js --stdio
```

Or via Streamable HTTP (while `npm run mcp:http` is running):

```bash
claude mcp add --scope user --transport http local-montage http://127.0.0.1:4321/mcp
```

### OpenAI Codex CLI

```bash
codex mcp add local-montage -- node /ABS/PATH/TO/local_montage/packages/mcp-server/dist/index.js --stdio
```

Add `tool_timeout_sec = 600` in `~/.codex/config.toml`:

```toml
[mcp_servers.local-montage]
command = "node"
args = ["/ABS/PATH/TO/local_montage/packages/mcp-server/dist/index.js", "--stdio"]
tool_timeout_sec = 600
```

### Google Antigravity

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "local-montage": {
      "command": "node",
      "args": ["/ABS/PATH/TO/local_montage/packages/mcp-server/dist/index.js", "--stdio"]
    }
  }
}
```

## Directing a Film

Connect the MCP server first (above): it supplies the production tools. Then start an agent chat in this repository and ask for a video. The [directing playbook](skills/local-montage/SKILL.md) tells the agent what to ask you and in which order to work.

- **Codex & Antigravity** discover the playbook automatically through `.agents/skills/local-montage` (or `AGENTS.md`). On Codex, you can also invoke it explicitly with `$local-montage`.
- **Claude Code and other agents** pick up the playbook automatically via `CLAUDE.md` / `AGENTS.md` in the repo root (or you can point any agent at `skills/local-montage/SKILL.md` directly).
- The workspace skill entry is a regular Markdown file on Windows and macOS. Run `npm run skills:sync` to install the complete playbook in the current user’s Codex, Claude Code and Antigravity skill folders. Run `npm run skills:sync -- --check` to verify the copies. Open a new client session after installation.

A final render can exceed the 600-second tool timeout above. The agent always cuts a fast low-res `draft` first for your review in Review Studio, then asks whether you want final `1080p` or `4K` delivery and records the exact choice via `draft_approve`. Use `job_submit` for long renders. See [linked editing and release workflow](LINKED_EDITING.md).

See [Production tools](PRODUCTION.md) for camera auditions, persistent jobs, storyboards, effects, interactive review and shared draft rendering.

Draft MP4s fit inside 640×640 without upscaling. Blender drafts use at most 16 samples. Timeline coordinates stay in project pixels. Before rendering, the compositor checks source paths and probes local audio files for an audio stream. Prompt-based audio generation still runs at the audio stage.

The `cut` result includes `review.sheets` and `review.reportPath` for drafts. Each PNG has up to five rows in timeline order, one shot per row, sampled at the start, middle and end. In `review.json`, sheet, row and frame indices start at zero. Shot end frames are exclusive. Transition overlaps split at the midpoint. Divide a frame number by `fps` to seek in seconds.

The scan checks downscaled frames for near-black or near-white images and large changes within a shot. Findings give inclusive frame ranges to inspect. Intentional flashes or fades can trigger them. The scan cannot assess composition, legibility or creative intent. A failed scan returns `review.error` and preserves the cut. Run `npm run verify:draft` to test the proxy, overlays, cache and review report with synthetic media.

### Design Themes & Series Templates

After a rough `draft` or final `1080p`/`4K` cut is approved, the agent will offer to save the film's visual identity (presentation/scripting style, palette, fonts, Blender lookdev/helpers, overlay conventions, and voice/audio choices) as a reusable template under `templates/<slug>/` (gitignored locally). New films start with three subject-specific concepts and a comparison with recent work via `direction_review`. Record a custom choice via `project_create(..., direction=...)`. Only explicit requests and confirmed series continuations inherit a saved theme via `project_create(..., template="<slug>")`.

## License

Copyright (C) 2026 Sanket Dongre. local-montage is free software: you can redistribute it and modify it under the terms of the GNU General Public License, version 3 or (at your option) any later version. It comes with no warranty. See [LICENSE](LICENSE).

Films you make with local-montage are yours; this license does not cover rendered output. Shot scripts that use Blender's Python API are a separate matter if you publish them: see [Blender's license FAQ](https://www.blender.org/support/faq/). Tools and assets you download or install separately (Blender, its add-ons, FFmpeg, GSAP, KaTeX, HyperFrames, Manim, Poly Haven, map and terrain data, voices and music) keep their own terms.
