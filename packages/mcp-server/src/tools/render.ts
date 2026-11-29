import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { getStudioUrl } from '@local-montage/shared';
import { deliverCut, runCut } from '@local-montage/compositor';
import {
  errResult,
  okResult,
  pngToPreviewImageBlock,
  resolveContainedPath,
  resolveExistingProjectDir,
  type McpContentBlock,
} from '../helpers.js';

export function registerRenderTools(server: McpServer): void {
  server.registerTool(
    'cut',
    {
      description: 'Compile a cache-aware cut (animatic, draft, or final), create an immutable Git commit + MP4, and return 4 filmstrip PNGs + Studio URL.',
      inputSchema: z.object({
        slug: z.string(),
        mode: z.enum(['animatic', 'draft', 'final']).default('draft'),
        message: z.string().default('render cut'),
      }),
    },
    async (args, ctx: any) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        // SDK v2: request metadata and related notifications live under ctx.mcpReq
        const progressToken = ctx?.mcpReq?._meta?.progressToken;
        const notify: ((n: { method: string; params: Record<string, unknown> }) => Promise<void>) | undefined =
          ctx?.mcpReq?.notify;

        const res = await runCut({
          projectDir: dir,
          mode: args.mode,
          message: args.message,
          onProgress: progressToken !== undefined && notify
            ? (progress, total, message) => {
                void notify({
                  method: 'notifications/progress',
                  params: { progressToken, progress, total, message },
                }).catch(() => {});
              }
            : undefined,
        });

        const images: McpContentBlock[] = [];
        for (const p of res.filmstripPaths) {
          const blk = await pngToPreviewImageBlock(p, 960);
          if (blk) images.push(blk);
        }

        const hash = res.manifest?.hash;
        const studioUrl = hash
          ? `${getStudioUrl()}/?project=${encodeURIComponent(args.slug)}&cut=${encodeURIComponent(hash)}`
          : `${getStudioUrl()}/?project=${encodeURIComponent(args.slug)}`;

        return okResult(
          {
            ok: true,
            cutHash: hash,
            branch: res.manifest?.branch,
            mode: args.mode,
            durationSec: res.durationSec,
            mp4Path: res.mp4Path,
            posterPath: res.posterPath,
            filmstripPaths: res.filmstripPaths,
            studioUrl,
            cachedShots: res.cachedShots,
            renderedShots: res.renderedShots,
            encoder: res.encoder,
            stage_timings_ms: res.stageTimingsMs,
          },
          images,
        );
      } catch (err) {
        return errResult('cut', err, t0, 'Verify timeline.json paths and check shot scripts with blender_still/hyperframes_check.');
      }
    },
  );

  server.registerTool(
    'deliver',
    {
      description: 'Render a final 1080p or 4K delivery MP4 from a frozen Git cut hash without altering the working tree.',
      inputSchema: z.object({
        slug: z.string(),
        cutHash: z.string().describe('Git commit hash of the approved cut'),
        resolution: z.enum(['1080p', '4k']).default('1080p'),
        outPath: z.string().optional().describe('Optional relative output path inside project/deliveries/'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const safeOut = args.outPath ? resolveContainedPath(dir, args.outPath) : undefined;
        const res = await deliverCut({
          projectDir: dir,
          cutHash: args.cutHash,
          resolution: args.resolution,
          outPath: safeOut,
        });
        return okResult({
          ok: true,
          outPath: res.outPath,
          probe: res.probe,
          stage_timings_ms: res.stageTimingsMs,
        });
      } catch (err) {
        return errResult('deliver', err, t0);
      }
    },
  );
}
