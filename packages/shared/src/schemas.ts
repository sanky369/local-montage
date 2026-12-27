import { ScriptSchema } from './script.js';
import { z } from 'zod';

export const AspectRatioSchema = z.enum(['16:9', '9:16', '1:1']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const RenderEngineSchema = z.enum(['EEVEE_NEXT', 'CYCLES', 'WORKBENCH']);
export type RenderEngine = z.infer<typeof RenderEngineSchema>;

export const RenderModeSchema = z.enum(['animatic', 'draft', 'final']);
export type RenderMode = z.infer<typeof RenderModeSchema>;

export const ProjectConfigSchema = z.object({
  slug: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  title: z.string().min(1),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  fps: z.number().int().min(1).max(120).default(24),
  aspect: AspectRatioSchema.default('16:9'),
  audioSampleRate: z.number().int().positive().default(48000),
  defaultEngine: z.enum(['EEVEE_NEXT', 'CYCLES']).default('EEVEE_NEXT'),
  template: z.string().optional(),
  createdAt: z.string().optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const ThemeTemplateFileKindSchema = z.enum([
  'asset',
  'overlay_reference',
  'shot_reference',
  'plan_reference',
  'other',
]);
export type ThemeTemplateFileKind = z.infer<typeof ThemeTemplateFileKindSchema>;

export const ThemeTemplateFileSchema = z.object({
  templatePath: z.string().min(1),
  projectPath: z.string().min(1),
  kind: ThemeTemplateFileKindSchema,
  description: z.string().optional(),
});
export type ThemeTemplateFile = z.infer<typeof ThemeTemplateFileSchema>;

export const ThemeTemplateSchema = z.object({
  version: z.literal(1).default(1),
  slug: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  description: z.string().min(1),
  sourceProject: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  format: z
    .object({
      aspect: AspectRatioSchema.default('16:9'),
      width: z.number().int().positive().default(1920),
      height: z.number().int().positive().default(1080),
      fps: z.number().int().min(1).max(120).default(24),
      defaultEngine: z.enum(['EEVEE_NEXT', 'CYCLES']).default('EEVEE_NEXT'),
    })
    .default({ aspect: '16:9', width: 1920, height: 1080, fps: 24, defaultEngine: 'EEVEE_NEXT' }),
  visualRegister: z.string().default('custom'),
  palette: z
    .object({
      background: z.string().optional(),
      surface: z.string().optional(),
      text: z.string().optional(),
      primary: z.string().optional(),
      secondary: z.string().optional(),
      accents: z.record(z.string(), z.string()).default({}),
    })
    .default({ accents: {} }),
  typography: z
    .object({
      displayFont: z.string().optional(),
      bodyFont: z.string().optional(),
      monoFont: z.string().optional(),
      captionStyle: z.string().optional(),
      cssNotes: z.string().optional(),
    })
    .default({}),
  blenderStyle: z
    .object({
      engine: RenderEngineSchema.optional(),
      samples: z.number().int().positive().optional(),
      bloomStrength: z.number().nonnegative().optional(),
      worldBgRgb: z.tuple([z.number(), z.number(), z.number()]).optional(),
      cameraLensMm: z.number().positive().optional(),
      lookdevNotes: z.string().optional(),
      finishNotes: z.string().optional(),
      sharedModules: z.array(z.string()).default([]),
    })
    .default({ sharedModules: [] }),
  overlayStyle: z
    .object({
      engine: z.enum(['hyperframes', 'manim', 'both', 'none']).optional(),
      animationFeel: z.string().optional(),
      katex: z.boolean().optional(),
      layoutNotes: z.string().optional(),
    })
    .default({}),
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
    .default({}),
  presentationStyle: z
    .object({
      scriptingStyle: z.string().optional(),
      pacingNotes: z.string().optional(),
      openingHookPattern: z.string().optional(),
      closingPattern: z.string().optional(),
      shotStructure: z.string().optional(),
    })
    .default({}),
  files: z.array(ThemeTemplateFileSchema).default([]),
  previewImage: z.string().optional(),
});
export type ThemeTemplate = z.infer<typeof ThemeTemplateSchema>;

export const TextureSpecSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['hyperframes', 'shot_mp4', 'svg', 'image']),
  sourcePath: z.string().min(1),
  outputPath: z.string().min(1),
  format: z.enum(['png', 'mp4', 'png_sequence']).default('png'),
  atSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  dependsOnShotId: z.string().optional(),
});
export type TextureSpec = z.infer<typeof TextureSpecSchema>;

export const TransitionInSchema = z.object({
  type: z.enum([
    'fade',
    'fadeblack',
    'fadewhite',
    'dissolve',
    'wipeleft',
    'wiperight',
    'slideleft',
    'slideright',
  ]).default('fade'),
  durationSec: z.number().positive().max(10).default(0.5),
});
export type TransitionIn = z.infer<typeof TransitionInSchema>;

export const VideoClipSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['blender', 'hyperframes', 'manim', 'footage', 'image']),
  sourcePath: z.string().min(1),
  /** manim only: Scene class to render when the file defines more than one */
  scene: z.string().optional(),
  startSec: z.number().nonnegative().default(0),
  durationSec: z.number().positive(),
  inSec: z.number().nonnegative().optional(),
  outSec: z.number().positive().optional(),
  engine: RenderEngineSchema.optional(),
  samples: z.number().int().positive().optional(),
  deps: z.array(z.string()).optional(),
  textureDeps: z.array(z.string()).optional(),
  transitionIn: TransitionInSchema.optional(),
  transparent: z.boolean().optional(),
  cacheKey: z.string().optional(),
});
export type VideoClip = z.infer<typeof VideoClipSchema>;

export const OverlayClipSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['hyperframes', 'manim', 'image', 'video']),
  sourcePath: z.string().min(1),
  /** manim only: Scene class to render when the file defines more than one */
  scene: z.string().optional(),
  startSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  x: z.union([z.number(), z.string()]).default(0),
  y: z.union([z.number(), z.string()]).default(0),
  opacity: z.number().min(0).max(1).default(1),
  /** "frame" scales the overlay to fill the timeline frame; "native" keeps its own pixel size. Default: frame for hyperframes and manim, native otherwise. */
  follow:z.object({shot:z.string().min(1),entity:z.string().min(1),mask:z.boolean().optional()}).optional(),
  fit: z.enum(['frame', 'native']).optional(),
  deps: z.array(z.string()).optional(),
  transparent: z.boolean().default(true),
});
export type OverlayClip = z.infer<typeof OverlayClipSchema>;

export const AudioTrackClipSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['music', 'sfx', 'voice']),
  filePath: z.string().min(1),
  startSec: z.number().nonnegative().default(0),
  durationSec: z.number().positive().optional(),
  volumeDb: z.number().default(0),
  fadeInSec: z.number().nonnegative().default(0),
  fadeOutSec: z.number().nonnegative().default(0),
  duckUnderVoice: z.boolean().optional(),
  pitchSemitones: z.number().optional(),
});
export type AudioTrackClip = z.infer<typeof AudioTrackClipSchema>;

export const AudioCueSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['music', 'sfx', 'voice']),
  filePath: z.string().optional(),
  prompt: z.string().optional(),
  voiceId: z.string().optional(),
  provider: z.enum(['elevenlabs', 'fal', 'local']).optional(),
  startSec: z.number().nonnegative().default(0),
  durationSec: z.number().positive().optional(),
  volumeDb: z.number().default(0),
  fadeInSec: z.number().nonnegative().default(0),
  fadeOutSec: z.number().nonnegative().default(0),
  duckUnderVoice: z.boolean().optional(),
  pitchSemitones: z.number().optional(),
});
export type AudioCue = z.infer<typeof AudioCueSchema>;

export const TimelineSchema = z.object({
  script: ScriptSchema.optional(),
  version: z.literal(1).default(1),
  project: ProjectConfigSchema,
  textures: z.array(TextureSpecSchema).default([]),
  tracks: z.object({
    video: z.array(VideoClipSchema).default([]),
    overlays: z.array(OverlayClipSchema).default([]),
    audio: z.array(AudioTrackClipSchema).default([]),
  }),
  cues: z.array(AudioCueSchema).default([]),
}).superRefine((t,ctx)=>{
  for (const [name,items] of Object.entries({...t.tracks,textures:t.textures,cues:t.cues})) {
    const seen=new Set<string>();
    for (const {id} of items) {
      if (seen.has(id)) ctx.addIssue({code:'custom',message:'Duplicate '+name+' clip id: '+id});
      seen.add(id);
    }
  }
});
export type Timeline = z.infer<typeof TimelineSchema>;

export const NormalizedBBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().positive().max(1),
  h: z.number().positive().max(1),
});
export type NormalizedBBox = z.infer<typeof NormalizedBBoxSchema>;

export const NoteSchema = z.object({
  id: z.string().min(1),
  cutHash: z.string().min(1),
  timestampSec: z.number().nonnegative(),
  frame: z.number().int().nonnegative(),
  shape: z.enum(['rect', 'ellipse']).default('rect'),
  bbox: NormalizedBBoxSchema,
  text: z.string().min(1),
  status: z.enum(['open', 'resolved']).default('open'),
  resolvedInCutHash: z.string().optional(),
  fullFramePath: z.string(),
  cropFramePath: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type Note = z.infer<typeof NoteSchema>;

export const CutManifestSchema = z.object({
  hash: z.string().min(1),
  branch: z.string().min(1),
  message: z.string(),
  mode: RenderModeSchema,
  timestamp: z.string(),
  durationSec: z.number().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
  mp4Path: z.string(),
  posterPath: z.string(),
  filmstripPaths: z.array(z.string()).default([]),
  cachedShots: z.array(z.string()).default([]),
  renderedShots: z.array(z.string()).default([]),
  stageTimingsMs: z.record(z.string(), z.number()).default({}),
});
export type CutManifest = z.infer<typeof CutManifestSchema>;

export const BlenderWorkerHealthSchema = z.object({
  ok: z.boolean(),
  blender_version: z.string(),
  python_version: z.string(),
  gpu_backend: z.string(),
  gpu_devices: z.array(z.string()),
  current_shot_id: z.string().nullable(),
  uptime_ms: z.number(),
});
export type BlenderWorkerHealth = z.infer<typeof BlenderWorkerHealthSchema>;

export const BlenderWorkerErrorSchema = z.object({
  ok: z.literal(false),
  error_type: z.string(),
  message: z.string(),
  file: z.string().nullable().optional(),
  line: z.number().int().nullable().optional(),
  traceback: z.string(),
});
export type BlenderWorkerError = z.infer<typeof BlenderWorkerErrorSchema>;

export const LiveRenderEventSchema = z.object({
  type: z.enum([
    'cut_start',
    'texture_start',
    'texture_done',
    'shot_cache_hit',
    'shot_render_start',
    'shot_render_done',
    'audio_start',
    'audio_done',
    'ffmpeg_start',
    'ffmpeg_done',
    'cut_done',
    'cut_error',
    'note_created',
    'note_updated',
  ]),
  projectSlug: z.string(),
  timestamp: z.string(),
  stage: z.string().optional(),
  shotId: z.string().optional(),
  cacheStatus: z.enum(['hit', 'miss']).optional(),
  elapsedMs: z.number().optional(),
  message: z.string().optional(),
  cutHash: z.string().optional(),
});
export type LiveRenderEvent = z.infer<typeof LiveRenderEventSchema>;
