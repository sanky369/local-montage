import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  generateAudioAsset,
  searchLocalSfx,
  transcribeAudio,
} from '@local-montage/compositor';
import { errResult, okResult, resolveContainedPath, resolveExistingProjectDir } from '../helpers.js';

export function registerAudioTools(server: McpServer): void {
  server.registerTool(
    'audio_transcribe',
    {
      description: 'Transcribe speech from an audio or video file to word-level timestamps using local Whisper or hyperframes transcribe.',
      inputSchema: z.object({
        slug: z.string(),
        mediaPath: z.string().describe('Relative path inside project directory to audio/video file'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const target = resolveContainedPath(dir, args.mediaPath);
        const res = await transcribeAudio(target);
        return okResult({ ok: true, ...res, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('audio_transcribe', err, t0);
      }
    },
  );

  server.registerTool(
    'audio_sfx_search',
    {
      description: 'Search local SFX folders (project assets/sfx, repo assets/sfx, LOCAL_SFX_DIR) by keywords.',
      inputSchema: z.object({
        slug: z.string().optional(),
        query: z.string().default(''),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = args.slug ? resolveExistingProjectDir(args.slug) : undefined;
        const matches = searchLocalSfx(args.query, dir);
        return okResult({
          ok: true,
          count: matches.length,
          matches,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('audio_sfx_search', err, t0);
      }
    },
  );

  server.registerTool(
    'audio_generate',
    {
      description: 'Generate cached voiceover, SFX, or music using optional BYOK ELEVENLABS_API_KEY or FAL_KEY.',
      inputSchema: z.object({
        slug: z.string(),
        kind: z.enum(['voice', 'sfx', 'music']),
        prompt: z.string().min(1),
        timing:z.boolean().optional().describe('Request character alignment with ElevenLabs voice'),
        voiceId: z.string().optional(),
        durationSec: z.number().positive().optional(),
        provider: z.enum(['elevenlabs', 'fal']).optional(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const res = await generateAudioAsset({
          projectDir: dir,
          kind: args.kind,
          prompt: args.prompt,
          voiceId: args.voiceId,timing:args.timing,
          durationSec: args.durationSec,
          provider: args.provider,
        });
        return okResult({ ...res, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('audio_generate', err, t0);
      }
    },
  );
}
