import {resolveEdit} from '@local-montage/compositor';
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
  type ThemeTemplate,
} from '@local-montage/shared';
import { loadThemeTemplate } from './templates.js';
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

const detail = z.string().trim().min(1).max(800);
const direction = z.object({
  concept: detail, setting: detail, palette: detail, typography: detail,
  materials: detail, lighting: detail, camera: detail, motion: detail, sound: detail,
  demonstration: detail, rationale: detail,
});
type Direction = z.infer<typeof direction>;
const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function recentDirections() {
  const recent = [];
  for (const entry of fs.readdirSync(getProjectsRoot(), {withFileTypes:true})) {
    if (!entry.isDirectory()) continue;
    const dir = getProjectDir(entry.name);
    const config = path.join(dir,'project.json');
    if (!fs.existsSync(config)) continue;
    try {
      const project = readProjectConfig(dir);
      const file = path.join(dir,'direction.json');
      const look = fs.existsSync(file) ? direction.parse(JSON.parse(fs.readFileSync(file,'utf8'))) : undefined;
      recent.push({slug:entry.name,template:project.template,look,
        updated:fs.statSync(look ? file : config).mtimeMs,
        plan:fs.existsSync(path.join(dir,'PLAN.md'))?path.join(dir,'PLAN.md'):undefined});
    } catch {
      recent.push({slug:entry.name, updated:0, look:undefined, warning:'Inspect project manually'});
    }
  }
  return recent.sort((a,b)=>b.updated-a.updated).slice(0,8);
}

export function registerProjectTools(server: McpServer): void {
  server.registerTool('direction_review',{
    description:'Review three original concepts for an open film brief against recent local productions. Inspect the suggested overlaps before recommending a look. No template is applied.',
    inputSchema:z.object({concepts:z.array(direction).length(3)}),
  },async ({concepts})=>{
    const recent=recentDirections();
    const comparisons=concepts.map((candidate,i)=>{
      const others=[...recent,...concepts.slice(0,i).map((look,j)=>({slug:'candidate '+(j+1),look}))];
      return {concept:candidate.concept,overlaps:others.flatMap(({slug,look})=>{
        if(!look)return [];
        const fields=(Object.keys(candidate) as (keyof Direction)[]).filter(k=>normalize(candidate[k])===normalize(look[k]));
        return fields.length?[{slug,fields}]:[];
      })};
    });
    return okResult({ok:true,recent,comparisons,guide:'Exact field matches only. Compare the actual staging, motion and frames too. Keep explicit user choices.'});
  });
  server.registerTool(
    'project_create',
    {
      description: 'Create a new local-montage film project initialized as a Git repo with default timeline.json, using original art direction by default. Inherit a template only on explicit request or confirmed series continuation.',
      inputSchema: z.object({
        slug: z.string().regex(/^[a-zA-Z0-9_-]+$/).describe('URL-safe project folder slug'),
        title: z.string().min(1),
        direction: direction.optional().describe('Selected subject-specific design for a new standalone production.'),
        template: z.string().min(1).optional().describe('Only for an explicitly requested template or confirmed series continuation.'),
        aspect: AspectRatioSchema.optional(),
        fps: z.number().int().min(1).max(120).optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        defaultEngine: z.enum(['EEVEE_NEXT', 'CYCLES']).optional(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        if(args.template && args.direction) throw Error('Choose either an original direction or a template.');
        assertValidSlug(args.slug);
        const projectDir = getProjectDir(args.slug);
        if (fs.existsSync(path.join(projectDir, 'project.json'))) {
          throw new Error(`Project "${args.slug}" already exists at ${projectDir}. Use project_open instead.`);
        }

        let loadedTemplate: { template: ThemeTemplate; templateDir: string } | null = null;
        if (args.template) {
          loadedTemplate = loadThemeTemplate(args.template);
        }
        const tpl = loadedTemplate?.template;

        // Check every bundled asset before creating anything: a project silently missing its theme modules is worse than an error
        if (loadedTemplate && tpl) {
          const missing = tpl.files
            .filter((f) => f.kind === 'asset')
            .filter((f) => {
              const src = resolveContainedPath(loadedTemplate.templateDir, f.templatePath);
              return !fs.existsSync(src) || !fs.statSync(src).isFile();
            })
            .map((f) => f.templatePath);
          if (missing.length > 0) {
            throw new Error(
              `Theme template "${tpl.slug}" is incomplete: missing bundled asset file(s) ${missing.join(', ')}. Re-save it with template_save(overwrite=true).`,
            );
          }
        }

        const aspect = args.aspect ?? tpl?.format.aspect ?? '16:9';
        const fps = args.fps ?? tpl?.format.fps ?? 24;
        const defaultEngine = args.defaultEngine ?? tpl?.format.defaultEngine ?? 'EEVEE_NEXT';

        const dims =
          args.width && args.height
            ? { width: args.width, height: args.height }
            : !args.aspect && tpl?.format.width && tpl?.format.height
              ? { width: tpl.format.width, height: tpl.format.height }
              : aspect === '9:16'
                ? { width: 1080, height: 1920 }
                : aspect === '1:1'
                  ? { width: 1080, height: 1080 }
                  : { width: 1920, height: 1080 };

        fs.mkdirSync(path.join(projectDir, 'shots'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'assets', 'textures'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'assets', 'sfx'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, '.montage', 'notes'), { recursive: true });

        const copiedAssets: string[] = [];
        let copiedPyAsset = false;
        if (loadedTemplate && tpl) {
          for (const f of tpl.files) {
            if (f.kind !== 'asset') continue;
            const src = resolveContainedPath(loadedTemplate.templateDir, f.templatePath);
            const dest = resolveContainedPath(projectDir, f.projectPath);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
            copiedAssets.push(f.projectPath);
            if (f.projectPath.toLowerCase().endsWith('.py') && f.projectPath.startsWith('assets/')) {
              copiedPyAsset = true;
            }
          }
          const assetsInit = path.join(projectDir, 'assets', '__init__.py');
          if (copiedPyAsset && !fs.existsSync(assetsInit)) {
            fs.writeFileSync(assetsInit, '', 'utf8');
          }
        }

        const config = ProjectConfigSchema.parse({
          slug: args.slug,
          title: args.title,
          width: dims.width,
          height: dims.height,
          fps,
          aspect,
          audioSampleRate: 48000,
          defaultEngine,
          template: tpl?.slug,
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

        if (args.direction) fs.writeFileSync(path.join(projectDir,'direction.json'), JSON.stringify(args.direction,null,2)+'\n');
        ensureProjectGitRepo(projectDir);

        return okResult({
          ok: true,
          project: config,
          projectDir,
          studioUrl: `${getStudioUrl()}/?project=${encodeURIComponent(config.slug)}`,
          artDirection: args.direction ?? (tpl ? {template:tpl.slug} : {mode:'original',next:'Develop three subject-specific concepts for an open brief and run direction_review.'}),
          appliedTemplate: tpl
            ? {
                slug: tpl.slug,
                name: tpl.name,
                copiedAssets,
                referenceFiles: tpl.files.filter((f) => f.kind !== 'asset'),
                visualRegister: tpl.visualRegister,
                palette: tpl.palette,
                typography: tpl.typography,
                blenderStyle: tpl.blenderStyle,
                overlayStyle: tpl.overlayStyle,
                voiceAndAudio: tpl.voiceAndAudio,
                presentationStyle: tpl.presentationStyle,
              }
            : undefined,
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
        resolveEdit(parsed);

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
