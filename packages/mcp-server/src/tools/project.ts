import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  AspectRatioSchema,
  ProjectConfigSchema,
  TimelineSchema,
  getProjectDir,
  getProjectsRoot,
  getStudioUrl,
} from '@local-montage/shared';
import {
  ensureProjectGitRepo,
  getCurrentBranch,
  hfInit,
  versionLog,
} from '@local-montage/compositor';
import {
  assertValidSlug,
  errResult,
  okResult,
  readProjectConfig,
  resolveContainedPath,
  resolveExistingProjectDir,
} from '../helpers.js';

export function registerProjectTools(server: McpServer): void {
  server.registerTool(
    'project_create',
    {
      description: 'Create a new local-montage film project initialized as a Git repo with default timeline.json.',
      inputSchema: z.object({
        slug: z.string().regex(/^[a-zA-Z0-9_-]+$/).describe('URL-safe project folder slug'),
        title: z.string().min(1),
        aspect: AspectRatioSchema.default('16:9'),
        fps: z.number().int().min(1).max(120).default(24),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        defaultEngine: z.enum(['EEVEE_NEXT', 'CYCLES']).default('EEVEE_NEXT'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        assertValidSlug(args.slug);
        const projectDir = getProjectDir(args.slug);
        if (fs.existsSync(path.join(projectDir, 'project.json'))) {
          throw new Error(`Project "${args.slug}" already exists at ${projectDir}. Use project_open instead.`);
        }

        const dims =
          args.width && args.height
            ? { width: args.width, height: args.height }
            : args.aspect === '9:16'
              ? { width: 1080, height: 1920 }
              : args.aspect === '1:1'
                ? { width: 1080, height: 1080 }
                : { width: 1920, height: 1080 };

        fs.mkdirSync(path.join(projectDir, 'shots'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'assets', 'textures'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'assets', 'sfx'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, '.montage', 'notes'), { recursive: true });

        const config = ProjectConfigSchema.parse({
          slug: args.slug,
          title: args.title,
          width: dims.width,
          height: dims.height,
          fps: args.fps,
          aspect: args.aspect,
          audioSampleRate: 48000,
          defaultEngine: args.defaultEngine,
          createdAt: new Date().toISOString(),
        });

        fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(config, null, 2), 'utf8');

        const timeline = TimelineSchema.parse({
          version: 1,
          project: config,
          textures: [],
          tracks: { video: [], overlays: [], audio: [] },
          cues: [],
        });
        fs.writeFileSync(path.join(projectDir, 'timeline.json'), JSON.stringify(timeline, null, 2), 'utf8');
        fs.writeFileSync(path.join(projectDir, '.montage', 'notes.json'), '[]\n', 'utf8');

        ensureProjectGitRepo(projectDir);

        return okResult({
          ok: true,
          project: config,
          projectDir,
          studioUrl: `${getStudioUrl()}/?project=${encodeURIComponent(config.slug)}`,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('project_create', err, t0);
      }
    },
  );

  server.registerTool(
    'project_open',
    {
      description: 'Open an existing project or list all projects in the workspace.',
      inputSchema: z.object({
        slug: z.string().optional().describe('Optional project slug to open; omit to list all projects.'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        if (!args.slug) {
          const root = getProjectsRoot();
          const slugs = fs
            .readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'project.json')))
            .map((d) => {
              const cfg = readProjectConfig(path.join(root, d.name));
              return { slug: cfg.slug, title: cfg.title, aspect: cfg.aspect, fps: cfg.fps };
            });
          return okResult({ ok: true, projects: slugs, stage_timings_ms: { total_ms: Date.now() - t0 } });
        }

        const dir = resolveExistingProjectDir(args.slug);
        const config = readProjectConfig(dir);
        const branch = getCurrentBranch(dir);
        const log = versionLog(dir, 10);
        return okResult({
          ok: true,
          project: config,
          projectDir: dir,
          branch,
          recentCuts: log.cuts.slice(0, 5),
          studioUrl: `${getStudioUrl()}/?project=${encodeURIComponent(config.slug)}`,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('project_open', err, t0);
      }
    },
  );

  server.registerTool(
    'project_info',
    {
      description: 'Inspect a project timeline, shot files, shared assets, textures, and open notes count.',
      inputSchema: z.object({
        slug: z.string(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const config = readProjectConfig(dir);
        const tlPath = path.join(dir, 'timeline.json');
        const timeline = fs.existsSync(tlPath) ? JSON.parse(fs.readFileSync(tlPath, 'utf8')) : null;

        const listFiles = (sub: string) => {
          const full = path.join(dir, sub);
          if (!fs.existsSync(full)) return [];
          return fs.readdirSync(full);
        };

        const notesPath = path.join(dir, '.montage', 'notes.json');
        const notes = fs.existsSync(notesPath) ? JSON.parse(fs.readFileSync(notesPath, 'utf8')) : [];
        const openNotes = notes.filter((n: any) => n.status === 'open').length;

        return okResult({
          ok: true,
          project: config,
          branch: getCurrentBranch(dir),
          shots: listFiles('shots'),
          assets: listFiles('assets'),
          textures: listFiles(path.join('assets', 'textures')),
          openNotesCount: openNotes,
          timeline,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('project_info', err, t0);
      }
    },
  );

  server.registerTool(
    'asset_import',
    {
      description: 'Import an external file (image, video, audio, font, blend) into project assets/ or write a shared Python asset module.',
      inputSchema: z.object({
        slug: z.string(),
        destRelativePath: z.string().describe('Destination path relative to project root, e.g. assets/desk.py or assets/sfx/boom.wav'),
        sourceFilePath: z.string().optional().describe('Absolute or workspace path of an existing file to copy in'),
        content: z.string().optional().describe('Text content to write directly (e.g. shared Python module under assets/desk.py)'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const dest = resolveContainedPath(dir, args.destRelativePath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });

        if (args.content !== undefined) {
          fs.writeFileSync(dest, args.content, 'utf8');
        } else if (args.sourceFilePath) {
          const src = path.resolve(args.sourceFilePath);
          if (!fs.existsSync(src)) throw new Error(`Source file not found: ${src}`);
          fs.copyFileSync(src, dest);
        } else {
          throw new Error('Provide either sourceFilePath or content');
        }

        return okResult({
          ok: true,
          path: dest,
          relativePath: path.relative(dir, dest).replace(/\\/g, '/'),
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('asset_import', err, t0);
      }
    },
  );

  server.registerTool(
    'shot_write',
    {
      description: 'Write a modular Blender Python shot script (e.g. shots/s01_hero.py) or scaffold/update a HyperFrames HTML shot.',
      inputSchema: z.object({
        slug: z.string(),
        relativePath: z.string().describe('Path relative to project root, e.g. shots/s01_hero.py or shots/s02_title/index.html'),
        content: z.string().describe('Full file contents'),
        initHyperframes: z.boolean().optional().describe('If true and writing a HyperFrames directory/index.html, run hyperframes init first if missing'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const dest = resolveContainedPath(dir, args.relativePath);
        const parentDir = path.dirname(dest);

        if (args.initHyperframes && path.basename(dest) === 'index.html' && !fs.existsSync(path.join(parentDir, 'hyperframes.json'))) {
          const cfg = readProjectConfig(dir);
          const resPreset = cfg.aspect === '9:16' ? 'portrait' : cfg.aspect === '1:1' ? 'square' : '1080p';
          await hfInit(parentDir, { resolution: resPreset });
        }

        fs.mkdirSync(parentDir, { recursive: true });
        fs.writeFileSync(dest, args.content, 'utf8');

        return okResult({
          ok: true,
          path: dest,
          relativePath: path.relative(dir, dest).replace(/\\/g, '/'),
          bytes: Buffer.byteLength(args.content, 'utf8'),
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('shot_write', err, t0);
      }
    },
  );

  server.registerTool(
    'timeline_write',
    {
      description: 'Validate and write timeline.json for a project (textures, video tracks, overlays, audio tracks, and cues).',
      inputSchema: z.object({
        slug: z.string(),
        timeline: z.record(z.string(), z.any()).describe('Full timeline object matching TimelineSchema'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const config = readProjectConfig(dir);
        const merged = {
          version: 1,
          ...args.timeline,
          // Keep project metadata canonical from project.json
          project: config,
        };
        const parsed = TimelineSchema.parse(merged);

        // Validate referenced shot_mp4 dependsOnShotId & unique clip ids
        const videoIds = new Set(parsed.tracks.video.map((v) => v.id));
        if (videoIds.size !== parsed.tracks.video.length) {
          throw new Error('Duplicate video clip id in tracks.video');
        }
        for (const tex of parsed.textures) {
          if (tex.dependsOnShotId && !videoIds.has(tex.dependsOnShotId)) {
            throw new Error(`Texture "${tex.id}" references unknown dependsOnShotId "${tex.dependsOnShotId}"`);
          }
        }

        const tlPath = path.join(dir, 'timeline.json');
        fs.writeFileSync(tlPath, JSON.stringify(parsed, null, 2), 'utf8');

        return okResult({
          ok: true,
          timelinePath: tlPath,
          videoClips: parsed.tracks.video.length,
          overlays: parsed.tracks.overlays.length,
          textures: parsed.textures.length,
          audioItems: parsed.tracks.audio.length + parsed.cues.length,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('timeline_write', err, t0, 'Ensure timeline matches TimelineSchema (tracks.video, tracks.overlays, tracks.audio).');
      }
    },
  );
}
