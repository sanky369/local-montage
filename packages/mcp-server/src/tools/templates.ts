import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  AspectRatioSchema,
  RenderEngineSchema,
  ThemeTemplateFileKindSchema,
  ThemeTemplateSchema,
  getTemplateDir,
  getTemplatesRoot,
  type ProjectConfig,
  type ThemeTemplate,
  type ThemeTemplateFile,
  type ThemeTemplateFileKind,
} from '@local-montage/shared';
import { versionLog } from '@local-montage/compositor';
import {
  assertValidSlug,
  errResult,
  okResult,
  pngToPreviewImageBlock,
  readProjectConfig,
  resolveContainedPath,
  resolveExistingProjectDir,
  type McpContentBlock,
} from '../helpers.js';

const MAX_INLINE_FILE_BYTES = 24 * 1024;

const FORBIDDEN_DIRS = new Set(['.montage', 'deliveries', 'node_modules', '__pycache__', '.git']);
const FORBIDDEN_EXTS = new Set(['.mp4', '.webm', '.mov', '.mp3', '.wav', '.flac', '.m4a', '.ogg', '.blend1', '.pyc']);

export function loadThemeTemplate(templateSlug: string): { template: ThemeTemplate; templateDir: string } {
  const safeSlug = assertValidSlug(templateSlug);
  const templateDir = getTemplateDir(safeSlug);
  const jsonPath = path.join(templateDir, 'template.json');
  if (!fs.existsSync(jsonPath)) {
    throw new Error(`Theme template "${safeSlug}" does not exist under ${getTemplatesRoot()}. Call template_list first.`);
  }
  const parsed = ThemeTemplateSchema.parse(JSON.parse(fs.readFileSync(jsonPath, 'utf8')));
  // The folder name is the template's identity: a copied or renamed folder must not keep answering to its old slug
  return { template: { ...parsed, slug: safeSlug }, templateDir };
}

function normalizeRelPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function validateCopyableProjectFile(sourceProjectDir: string, rawRelPath: string): { absSrc: string; relPosix: string } {
  const absSrc = resolveContainedPath(sourceProjectDir, rawRelPath);
  const relPosix = normalizeRelPosix(path.relative(sourceProjectDir, absSrc));
  // Compare lowercased: Windows and default macOS volumes resolve ".MONTAGE/" and "Assets/VO/" to the same folders
  const lowerRel = relPosix.toLowerCase();
  const parts = lowerRel.split('/');

  if (parts.some((p) => FORBIDDEN_DIRS.has(p)) || lowerRel === 'assets/vo' || lowerRel.startsWith('assets/vo/')) {
    throw new Error(`Template cannot bundle generated/runtime path "${relPosix}".`);
  }
  const ext = path.extname(absSrc).toLowerCase();
  if (FORBIDDEN_EXTS.has(ext)) {
    throw new Error(`Template cannot bundle binary/cache file "${relPosix}" (${ext}).`);
  }
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isFile()) {
    throw new Error(`Source file not found or is not a file: "${relPosix}"`);
  }
  return { absSrc, relPosix };
}

function inferReferenceKind(relPosix: string): ThemeTemplateFileKind {
  const lower = relPosix.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.css')) return 'overlay_reference';
  if (lower.endsWith('.md')) return 'plan_reference';
  if (lower.endsWith('.py')) return 'shot_reference';
  return 'other';
}

const INLINE_TEXT_EXTS = new Set([
  '.py', '.html', '.htm', '.css', '.js', '.mjs', '.ts', '.json', '.md', '.txt', '.svg',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.glsl', '.osl', '.xml', '.srt', '.vtt',
]);

function isInlineTextFile(absPath: string): boolean {
  return INLINE_TEXT_EXTS.has(path.extname(absPath).toLowerCase());
}

function readHead(absPath: string, maxBytes: number): Buffer {
  const buf = Buffer.alloc(Math.min(fs.statSync(absPath).size, maxBytes));
  const fd = fs.openSync(absPath, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf;
}

/** Reads at most MAX_INLINE_FILE_BYTES from disk, so a large file is never loaded whole. */
function readBoundedTextFile(absPath: string): { content: string; truncated: boolean; bytes: number } {
  const bytes = fs.statSync(absPath).size;
  const truncated = bytes > MAX_INLINE_FILE_BYTES;
  const content = readHead(absPath, MAX_INLINE_FILE_BYTES).toString('utf8');
  return { content: truncated ? content + '\n... [truncated]' : content, truncated, bytes };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The preview is returned to the client as image bytes, so it must really be a PNG and nothing else. */
function assertPngFile(absPath: string, label: string): void {
  if (path.extname(absPath).toLowerCase() !== '.png') {
    throw new Error(`Preview image must be a .png file: ${label}`);
  }
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`Preview image not found: ${label}`);
  }
  if (!readHead(absPath, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new Error(`Preview image is not a valid PNG: ${label}`);
  }
}

function dimsForAspect(aspect: string): { width: number; height: number } | null {
  if (aspect === '9:16') return { width: 1080, height: 1920 };
  if (aspect === '1:1') return { width: 1080, height: 1080 };
  if (aspect === '16:9') return { width: 1920, height: 1080 };
  return null;
}

const ReferenceFileArgSchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    kind: ThemeTemplateFileKindSchema.optional(),
    description: z.string().optional(),
  }),
]);

export function registerTemplateTools(server: McpServer): void {
  server.registerTool(
    'template_list',
    {
      description: 'For explicit requests and established series only. List saved reusable design themes / series templates (colors, typography, Blender lookdev, overlays, voice, scripting style, and shared assets).',
      inputSchema: z.object({}),
    },
    async () => {
      const t0 = Date.now();
      try {
        const root = getTemplatesRoot();
        const templates: Array<Record<string, unknown>> = [];

        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          // Dot-folders are template_save staging/backup directories
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const jsonPath = path.join(root, entry.name, 'template.json');
          if (!fs.existsSync(jsonPath)) continue;
          try {
            const tpl = ThemeTemplateSchema.parse(JSON.parse(fs.readFileSync(jsonPath, 'utf8')));
            const assetCount = tpl.files.filter((f) => f.kind === 'asset').length;
            const referenceCount = tpl.files.length - assetCount;
            const hasPreview = Boolean(
              tpl.previewImage && fs.existsSync(resolveContainedPath(path.join(root, entry.name), tpl.previewImage)),
            );
            templates.push({
              slug: entry.name,
              name: tpl.name,
              description: tpl.description,
              visualRegister: tpl.visualRegister,
              sourceProject: tpl.sourceProject,
              format: tpl.format,
              voiceName: tpl.voiceAndAudio.voiceName,
              voiceId: tpl.voiceAndAudio.voiceId,
              assetCount,
              referenceCount,
              hasPreview,
              updatedAt: tpl.updatedAt,
            });
          } catch (err) {
            // Keep it visible so it can be repaired (template_save overwrite=true) or removed (template_delete)
            templates.push({
              slug: entry.name,
              malformed: true,
              error: `template.json is invalid: ${(err as Error)?.message || String(err)}`.slice(0, 400),
            });
          }
        }

        templates.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        return okResult({ ok: true, templates, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('template_list', err, t0);
      }
    },
  );

  server.registerTool(
    'template_get',
    {
      description: 'Inspect a saved design theme template, optionally including bundled asset/reference file contents and an inline preview PNG.',
      inputSchema: z.object({
        templateSlug: z.string(),
        includeFiles: z.boolean().default(true).describe('Include text contents of bundled assets and style reference files'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const { template, templateDir } = loadThemeTemplate(args.templateSlug);
        const fileContents: Array<Record<string, unknown>> = [];

        if (args.includeFiles) {
          for (const f of template.files) {
            const abs = resolveContainedPath(templateDir, f.templatePath);
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
            const meta = { templatePath: f.templatePath, projectPath: f.projectPath, kind: f.kind, description: f.description };
            if (!isInlineTextFile(abs)) {
              // Fonts, textures, .blend etc.: list them, never decode binary as text
              fileContents.push({ ...meta, bytes: fs.statSync(abs).size, binary: true });
              continue;
            }
            const read = readBoundedTextFile(abs);
            fileContents.push({ ...meta, bytes: read.bytes, truncated: read.truncated, content: read.content });
          }
        }

        const images: McpContentBlock[] = [];
        if (template.previewImage) {
          const absPreview = resolveContainedPath(templateDir, template.previewImage);
          const blk = await pngToPreviewImageBlock(absPreview, 960);
          if (blk) images.push(blk);
        }

        return okResult(
          {
            ok: true,
            template,
            templateDir,
            bundledFiles: args.includeFiles ? fileContents : undefined,
            stage_timings_ms: { total_ms: Date.now() - t0 },
          },
          images,
        );
      } catch (err) {
        return errResult('template_get', err, t0);
      }
    },
  );

  server.registerTool(
    'template_save',
    {
      description: 'Save a reusable design theme / series template (presentation style, colors, typography, Blender lookdev, overlays, voice, scripting notes, and shared assets) under templates/<slug>/.',
      inputSchema: z.object({
        templateSlug: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        name: z.string().min(1),
        description: z.string().min(1),
        sourceProjectSlug: z.string().optional().describe('Optional existing project slug to source defaults, assetFiles, referenceFiles, and preview poster'),
        overwrite: z.boolean().default(false),
        format: z
          .object({
            aspect: AspectRatioSchema.optional(),
            width: z.number().int().positive().optional(),
            height: z.number().int().positive().optional(),
            fps: z.number().int().min(1).max(120).optional(),
            defaultEngine: z.enum(['EEVEE_NEXT', 'CYCLES']).optional(),
          })
          .optional(),
        visualRegister: z.string().optional(),
        palette: z
          .object({
            background: z.string().optional(),
            surface: z.string().optional(),
            text: z.string().optional(),
            primary: z.string().optional(),
            secondary: z.string().optional(),
            accents: z.record(z.string(), z.string()).optional(),
          })
          .optional(),
        typography: z
          .object({
            displayFont: z.string().optional(),
            bodyFont: z.string().optional(),
            monoFont: z.string().optional(),
            captionStyle: z.string().optional(),
            cssNotes: z.string().optional(),
          })
          .optional(),
        blenderStyle: z
          .object({
            engine: RenderEngineSchema.optional(),
            samples: z.number().int().positive().optional(),
            bloomStrength: z.number().nonnegative().optional(),
            worldBgRgb: z.tuple([z.number(), z.number(), z.number()]).optional(),
            cameraLensMm: z.number().positive().optional(),
            lookdevNotes: z.string().optional(),
            finishNotes: z.string().optional(),
            sharedModules: z.array(z.string()).optional(),
          })
          .optional(),
        overlayStyle: z
          .object({
            engine: z.enum(['hyperframes', 'manim', 'both', 'none']).optional(),
            animationFeel: z.string().optional(),
            katex: z.boolean().optional(),
            layoutNotes: z.string().optional(),
          })
          .optional(),
        voiceAndAudio: z
          .object({
            provider: z.enum(['elevenlabs', 'fal', 'local', 'none']).optional(),
            voiceName: z.string().optional(),
            voiceId: z.string().optional(),
            deliveryNotes: z.string().optional(),
            musicStyle: z.string().optional(),
            duckUnderVoice: z.boolean().optional(),
            audioNotes: z.string().optional(),
          })
          .optional(),
        presentationStyle: z
          .object({
            scriptingStyle: z.string().optional(),
            pacingNotes: z.string().optional(),
            openingHookPattern: z.string().optional(),
            closingPattern: z.string().optional(),
            shotStructure: z.string().optional(),
          })
          .optional(),
        assetFiles: z.array(z.string().min(1)).optional().describe('Relative paths inside sourceProjectSlug to copy as reusable project assets (e.g. assets/lattice.py)'),
        referenceFiles: z.array(ReferenceFileArgSchema).optional().describe('Relative paths inside sourceProjectSlug to bundle as style reference examples (not copied into new project shots)'),
        previewImagePath: z.string().optional().describe('Optional PNG preview path (relative to sourceProjectSlug or absolute). Defaults to latest cut poster.png when available.'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const slug = assertValidSlug(args.templateSlug);
        const templateDir = getTemplateDir(slug);
        const templateJsonPath = path.join(templateDir, 'template.json');

        let existingCreatedAt: string | undefined;
        if (fs.existsSync(templateJsonPath)) {
          if (!args.overwrite) {
            throw new Error(`Template "${slug}" already exists at ${templateDir}. Pass overwrite=true to replace it.`);
          }
          try {
            existingCreatedAt = JSON.parse(fs.readFileSync(templateJsonPath, 'utf8')).createdAt;
          } catch {
            // ignore corrupted prior createdAt
          }
        }

        let sourceProjectDir: string | undefined;
        let sourceConfig: ProjectConfig | undefined;
        if (args.sourceProjectSlug) {
          sourceProjectDir = resolveExistingProjectDir(args.sourceProjectSlug);
          sourceConfig = readProjectConfig(sourceProjectDir);
        } else if (
          (args.assetFiles && args.assetFiles.length > 0) ||
          (args.referenceFiles && args.referenceFiles.length > 0) ||
          (args.previewImagePath && !path.isAbsolute(args.previewImagePath))
        ) {
          throw new Error('sourceProjectSlug is required when bundling assetFiles, referenceFiles, or a relative previewImagePath.');
        }

        const copyPlan: Array<{ absSrc: string; templateRel: string; meta: ThemeTemplateFile }> = [];
        const seenTemplatePaths = new Map<string, string>();
        // true = already planned from the same source file (harmless duplicate); throws when two different files collide
        const alreadyPlanned = (templateRel: string, absSrc: string, relPosix: string): boolean => {
          const key = templateRel.toLowerCase();
          const prior = seenTemplatePaths.get(key);
          if (prior === undefined) {
            seenTemplatePaths.set(key, absSrc);
            return false;
          }
          if (prior.toLowerCase() === absSrc.toLowerCase()) return true;
          throw new Error(
            `Template files collide: "${relPosix}" and "${normalizeRelPosix(path.relative(sourceProjectDir!, prior))}" would both be bundled as "${templateRel}". Rename one of them or drop it.`,
          );
        };

        if (sourceProjectDir && args.assetFiles) {
          for (const rawRel of args.assetFiles) {
            const { absSrc, relPosix } = validateCopyableProjectFile(sourceProjectDir, rawRel);
            const templateRel = relPosix.startsWith('assets/') ? relPosix : `assets/${relPosix}`;
            if (alreadyPlanned(templateRel, absSrc, relPosix)) continue;
            copyPlan.push({
              absSrc,
              templateRel,
              meta: {
                templatePath: templateRel,
                projectPath: relPosix,
                kind: 'asset',
              },
            });
          }
        }

        if (sourceProjectDir && args.referenceFiles) {
          for (const entry of args.referenceFiles) {
            const rawRel = typeof entry === 'string' ? entry : entry.path;
            const { absSrc, relPosix } = validateCopyableProjectFile(sourceProjectDir, rawRel);
            const templateRel = `reference/${relPosix}`;
            if (alreadyPlanned(templateRel, absSrc, relPosix)) continue;
            const kind = typeof entry === 'string' || !entry.kind ? inferReferenceKind(relPosix) : entry.kind;
            copyPlan.push({
              absSrc,
              templateRel,
              meta: {
                templatePath: templateRel,
                projectPath: relPosix,
                kind,
                description: typeof entry === 'string' ? undefined : entry.description,
              },
            });
          }
        }

        let resolvedPreviewSrc: string | undefined;
        if (args.previewImagePath) {
          resolvedPreviewSrc = path.isAbsolute(args.previewImagePath)
            ? path.resolve(args.previewImagePath)
            : resolveContainedPath(sourceProjectDir!, args.previewImagePath);
          assertPngFile(resolvedPreviewSrc, args.previewImagePath);
        } else if (sourceProjectDir) {
          try {
            const log = versionLog(sourceProjectDir, 10);
            const poster = log.cuts.find((c) => c.manifest?.posterPath && fs.existsSync(c.manifest.posterPath))?.manifest?.posterPath;
            if (poster) resolvedPreviewSrc = poster;
          } catch {
            // optional preview; ignore if project has no git history/cuts yet
          }
        }

        const previewRel = resolvedPreviewSrc ? 'preview.png' : undefined;

        // An aspect override without explicit dimensions must not inherit the source project's width/height
        const formatAspect = args.format?.aspect ?? sourceConfig?.aspect ?? '16:9';
        const aspectOverridden = Boolean(args.format?.aspect) && args.format?.aspect !== sourceConfig?.aspect;
        const formatDims =
          args.format?.width && args.format?.height
            ? { width: args.format.width, height: args.format.height }
            : sourceConfig && !aspectOverridden
              ? { width: sourceConfig.width, height: sourceConfig.height }
              : dimsForAspect(formatAspect) ?? { width: 1920, height: 1080 };

        const now = new Date().toISOString();
        const template = ThemeTemplateSchema.parse({
          version: 1,
          slug,
          name: args.name,
          description: args.description,
          sourceProject: sourceConfig?.slug ?? args.sourceProjectSlug,
          createdAt: existingCreatedAt || now,
          updatedAt: now,
          format: {
            aspect: formatAspect,
            width: formatDims.width,
            height: formatDims.height,
            fps: args.format?.fps ?? sourceConfig?.fps ?? 24,
            defaultEngine: args.format?.defaultEngine ?? sourceConfig?.defaultEngine ?? 'EEVEE_NEXT',
          },
          visualRegister: args.visualRegister ?? 'custom',
          palette: args.palette ?? { accents: {} },
          typography: args.typography ?? {},
          blenderStyle: args.blenderStyle ?? { sharedModules: [] },
          overlayStyle: args.overlayStyle ?? {},
          voiceAndAudio: args.voiceAndAudio ?? {},
          presentationStyle: args.presentationStyle ?? {},
          files: copyPlan.map((c) => c.meta),
          previewImage: previewRel,
        });

        // Build the whole template in a staging folder and swap it in, so a failed copy never leaves
        // template.json pointing at files that are gone (and an overwrite never mixes old and new files).
        const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const stagingDir = path.join(getTemplatesRoot(), `.${slug}.staging_${stamp}`);
        const backupDir = path.join(getTemplatesRoot(), `.${slug}.old_${stamp}`);
        try {
          fs.mkdirSync(stagingDir, { recursive: true });
          for (const item of copyPlan) {
            const dest = resolveContainedPath(stagingDir, item.templateRel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(item.absSrc, dest);
          }
          if (resolvedPreviewSrc) {
            fs.copyFileSync(resolvedPreviewSrc, path.join(stagingDir, 'preview.png'));
          }
          fs.writeFileSync(path.join(stagingDir, 'template.json'), JSON.stringify(template, null, 2) + '\n', 'utf8');

          const hadPrevious = fs.existsSync(templateDir);
          if (hadPrevious) fs.renameSync(templateDir, backupDir);
          try {
            fs.renameSync(stagingDir, templateDir);
          } catch (swapErr) {
            if (hadPrevious) fs.renameSync(backupDir, templateDir);
            throw swapErr;
          }
          fs.rmSync(backupDir, { recursive: true, force: true });
        } finally {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }

        return okResult({
          ok: true,
          templateSlug: template.slug,
          templateDir,
          filesSaved: template.files.length,
          hasPreview: Boolean(previewRel),
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('template_save', err, t0);
      }
    },
  );

  server.registerTool(
    'template_delete',
    {
      description: 'Delete a saved design theme template from templates/<slug>/.',
      inputSchema: z.object({
        templateSlug: z.string(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        // Deliberately does not parse template.json: a malformed template must still be removable
        const slug = assertValidSlug(args.templateSlug);
        const templateDir = getTemplateDir(slug);
        if (!fs.existsSync(templateDir) || !fs.statSync(templateDir).isDirectory()) {
          throw new Error(`Theme template "${slug}" does not exist under ${getTemplatesRoot()}. Call template_list first.`);
        }
        fs.rmSync(templateDir, { recursive: true, force: true });
        return okResult({
          ok: true,
          deletedSlug: slug,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('template_delete', err, t0);
      }
    },
  );
}
