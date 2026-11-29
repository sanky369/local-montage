# local-montage

A 100% local, agent-native 3D & motion video studio. Zero video diffusion models — every frame is programmed as real code in **Blender 5.3** (`EEVEE` raytracing / `CYCLES` OptiX/Metal, `AgX`, `Fog Glow`) and **HyperFrames** (HTML/CSS/GSAP), compiled onto a multi-track **FFmpeg** timeline with AST-aware SHA-256 shot caching, Git-backed cut versioning, and a dark-mode **Browser Review Studio** with frame-pinned region notes.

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
