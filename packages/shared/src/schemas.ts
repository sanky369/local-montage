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
  createdAt: z.string().optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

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
  version: z.literal(1).default(1),
  project: ProjectConfigSchema,
  textures: z.array(TextureSpecSchema).default([]),
  tracks: z.object({
    video: z.array(VideoClipSchema).default([]),
    overlays: z.array(OverlayClipSchema).default([]),
    audio: z.array(AudioTrackClipSchema).default([]),
  }),
  cues: z.array(AudioCueSchema).default([]),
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
