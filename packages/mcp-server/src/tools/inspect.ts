import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  hfCheck,
  hfLint,
  hfRenderTexture,
  hfSnapshot,
  sharedBlenderClient,
} from '@local-montage/compositor';
import {
  errResult,
  okResult,
  pngToPreviewImageBlock,
  readProjectConfig,
  resolveContainedPath,
  resolveExistingProjectDir,
  type McpContentBlock,
} from '../helpers.js';

export function registerInspectTools(server: McpServer): void {
  server.registerTool(
    'worker_health',
    {
      description: 'Check persistent warm Blender worker status (version, GPU backend, busy state, current shot) without interrupting any active render.',
      inputSchema: z.object({}),
    },
    async () => {
      const t0 = Date.now();
      try {
        const health = await sharedBlenderClient.ensureRunning();
        return okResult({
          ok: true,
          worker: health,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('worker_health', err, t0);
      }
    },
  );

  server.registerTool(
    'blender_describe',
    {
      description: 'Run a Blender shot script (or inspect current warm scene) and return structured scene graph, transforms, materials, lights, and camera frustum visibility flags.',
      inputSchema: z.object({
        slug: z.string(),
        shotPath: z.string().optional().describe('Relative path to shot .py file inside project'),
        shotId: z.string().optional(),
        frame: z.number().int().min(1).optional(),
        clean: z.boolean().default(true),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const cfg = readProjectConfig(dir);
        const scriptPath = args.shotPath ? resolveContainedPath(dir, args.shotPath) : undefined;
        const res = await sharedBlenderClient.describe({
          scriptPath,
          shotId: args.shotId || args.shotPath,
          projectDir: dir,
          clean: args.clean,
          frame: args.frame,
          width: cfg.width,
          height: cfg.height,
          fps: cfg.fps,
        });
        return okResult({
          ok: true,
          scene: res.scene,
          stage_timings_ms: { blender_ms: res.elapsed_ms, total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('blender_describe', err, t0, 'Inspect Python traceback in details.file and details.line.');
      }
    },
  );

  server.registerTool(
    'blender_still',
    {
      description: 'Render 1-3 draft or final PNG stills of a Blender shot via the warm GPU worker and return them inline for visual inspection.',
      inputSchema: z.object({
        slug: z.string(),
        shotPath: z.string().describe('Relative path to shot .py file inside project'),
        shotId: z.string().optional(),
        frames: z.array(z.number().int().min(1)).min(1).max(3).default([1]),
        quality: z.enum(['animatic', 'draft', 'final']).default('draft'),
        engine: z.enum(['EEVEE_NEXT', 'CYCLES', 'WORKBENCH']).optional(),
        samples: z.number().int().positive().optional(),
        transparent: z.boolean().default(false),
        clean: z.boolean().default(true),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const cfg = readProjectConfig(dir);
        const scriptPath = resolveContainedPath(dir, args.shotPath);
        const outDir = path.join(dir, '.montage', 'tmp', 'stills', String(Date.now()));

        const res = await sharedBlenderClient.still({
          scriptPath,
          shotId: args.shotId || args.shotPath,
          projectDir: dir,
          clean: args.clean,
          frames: args.frames,
          quality: args.quality,
          engine: args.engine || cfg.defaultEngine,
          width: cfg.width,
          height: cfg.height,
          fps: cfg.fps,
          samples: args.samples,
          outputDir: outDir,
          transparent: args.transparent,
        });

        const images: McpContentBlock[] = [];
        for (const p of res.paths) {
          const blk = await pngToPreviewImageBlock(p);
          if (blk) images.push(blk);
        }

        return okResult(
          {
            ok: true,
            paths: res.paths,
            render_profile: res.render_profile,
            stage_timings_ms: { blender_ms: res.elapsed_ms, total_ms: Date.now() - t0 },
          },
          images,
        );
      } catch (err) {
        return errResult('blender_still', err, t0, 'Fix any Python traceback or camera framing error before cutting.');
      }
    },
  );

  server.registerTool(
    'hyperframes_check',
    {
      description: 'Run HyperFrames lint + check --json + snapshot --at on a 2D HTML composition and return audit JSON plus inline PNG screenshots.',
      inputSchema: z.object({
        slug: z.string(),
        compositionDir: z.string().describe('Relative path to HyperFrames shot directory inside project, e.g. shots/s02_title'),
        timestampsSec: z.array(z.number().nonnegative()).min(1).max(4).default([0.2, 1.0]),
        strict: z.boolean().default(false),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const compDir = resolveContainedPath(dir, args.compositionDir);
        const lintRes = await hfLint(compDir);
        const checkRes = await hfCheck(compDir, { strict: args.strict });
        const snapDir = path.join(dir, '.montage', 'tmp', 'hf_snaps', String(Date.now()));
        const snapRes = await hfSnapshot(compDir, args.timestampsSec, snapDir);

        const images: McpContentBlock[] = [];
        for (const p of snapRes.paths) {
          const blk = await pngToPreviewImageBlock(p);
          if (blk) images.push(blk);
        }

        return okResult(
          {
            ok: lintRes.ok && checkRes.ok,
            lint: lintRes.report,
            check: checkRes.report,
            snapshotPaths: snapRes.paths,
            stage_timings_ms: { total_ms: Date.now() - t0 },
          },
          images,
        );
      } catch (err) {
        return errResult('hyperframes_check', err, t0);
      }
    },
  );

  server.registerTool(
    'texture_render',
    {
      description: 'Render a HyperFrames 2D composition into project/assets/textures/<name>.(png|mp4) so Blender 3D shots can map it onto meshes via helpers.textures.',
      inputSchema: z.object({
        slug: z.string(),
        sourceDir: z.string().describe('Relative path to HyperFrames composition directory'),
        outputName: z.string().describe('Output file name under assets/textures/, e.g. sketch.png or poster.mp4'),
        format: z.enum(['png', 'mp4', 'png_sequence']).default('png'),
        atSec: z.number().nonnegative().default(0.5),
        quality: z.enum(['draft', 'looks', 'delivery']).default('looks'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const cfg = readProjectConfig(dir);
        const srcDir = resolveContainedPath(dir, args.sourceDir);
        const texturesBase = path.join(dir, 'assets', 'textures');
        fs.mkdirSync(texturesBase, { recursive: true });
        const outPath = resolveContainedPath(texturesBase, args.outputName);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });

        await hfRenderTexture(srcDir, {
          outPath,
          format: args.format,
          atSec: args.atSec,
          quality: args.quality,
          fps: cfg.fps,
        });

        const images: McpContentBlock[] = [];
        if (args.format === 'png') {
          const blk = await pngToPreviewImageBlock(outPath);
          if (blk) images.push(blk);
        }

        return okResult(
          {
            ok: true,
            outputPath: outPath,
            relativePath: path.relative(dir, outPath).replace(/\\/g, '/'),
            stage_timings_ms: { total_ms: Date.now() - t0 },
          },
          images,
        );
      } catch (err) {
        return errResult('texture_render', err, t0);
      }
    },
  );
}
