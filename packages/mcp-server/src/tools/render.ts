import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { getStudioUrl } from '@local-montage/shared';
import {
  changedPathsSinceCut,
  deliverCut,
  findLatestCut,
  getCutManifestForRef,
  runCut,
} from '@local-montage/compositor';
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
      description: 'Compile a cache-aware cut (animatic, draft, or final), create an immutable Git commit + MP4, and return 4 filmstrip PNGs + Studio URL. Always render a fast low-res draft cut for user review before final.',
      inputSchema: z.object({
        slug: z.string(),
        mode: z.enum(['animatic', 'draft', 'final']).default('draft'),
        message: z.string().default('render cut'),
        allowSkipDraft: z
          .boolean()
          .optional()
          .default(false)
          .describe('Emergency override only when the user explicitly asks to skip draft review'),
      }),
    },
    async (args, ctx: any) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);

        if (args.mode === 'final' && !args.allowSkipDraft) {
          const hint =
            'Call cut(slug, mode="draft") first, share studioUrl for approval, then ask the user whether they want final 1080p or 4K.';
          const draft = findLatestCut(dir, ['draft']);
          if (!draft) {
            return errResult(
              'cut',
              new Error(
                'Draft review required before final render: run cut with mode="draft" first so the user can review a fast low-res cut in Review Studio before committing GPU time to final 1080p/4K.',
              ),
              t0,
              hint,
            );
          }
          const changed = changedPathsSinceCut(dir, draft.hash);
          if (changed.length > 0) {
            const shown = changed.slice(0, 8).join(', ') + (changed.length > 8 ? `, +${changed.length - 8} more` : '');
            return errResult(
              'cut',
              new Error(
                `Draft review required before final render: the project changed since the last draft cut ${draft.hash} (${shown}). Re-run cut with mode="draft" so the user reviews what will actually be rendered.`,
              ),
              t0,
              hint,
            );
          }
        }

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

        const nextStepHint =
          args.mode === 'draft'
            ? "Inspect review.sheets and review.reportPath for every shot and flagged frame range. Share studioUrl and filmstrip with the user to review this fast low-res draft. Once approved, ask the user: (1) whether they want final 1080p or 4K delivery (then call deliver with that resolution), and (2) whether to save this film's style as a reusable template via template_save."
            : args.mode === 'final'
              ? "Final cut complete. Ask the user if they want to save this film's design theme (colors, fonts, Blender lookdev, voice, explaining style) as a reusable template via template_save for future videos in this series."
              : undefined;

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
            review: res.review,
            studioUrl,
            cachedShots: res.cachedShots,
            renderedShots: res.renderedShots,
            encoder: res.encoder,
            nextStepHint,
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
      description: 'Render a final 1080p or 4K delivery MP4 from a frozen Git cut hash without altering the working tree. Always ask the user whether they want 1080p or 4K before calling.',
      inputSchema: z.object({
        slug: z.string(),
        cutHash: z.string().describe('Git commit hash of the approved cut'),
        profile: z.enum(['web','prores','dnxhr']).default('web'),
        resolution: z.enum(['1080p', '4k']).describe('Required: ask the user whether they want final 1080p or 4k delivery before calling deliver'),
        outPath: z.string().optional().describe('Optional relative output path inside project/deliveries/'),
        allowSkipDraft: z
          .boolean()
          .optional()
          .default(false)
          .describe('Emergency override only when the user explicitly asks to deliver a commit that was never reviewed as a draft cut'),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const safeOut = args.outPath ? resolveContainedPath(dir, args.outPath) : undefined;

        if (!args.allowSkipDraft) {
          const reviewed = getCutManifestForRef(dir, args.cutHash);
          if (!reviewed || (reviewed.mode !== 'draft' && reviewed.mode !== 'final')) {
            return errResult(
              'deliver',
              new Error(
                `Draft review required before delivery: "${args.cutHash}" is ${reviewed ? `an ${reviewed.mode} cut` : 'not a rendered cut'}, not a reviewed draft. Deliver from the cutHash returned by cut(mode="draft") once the user has approved it.`,
              ),
              t0,
              'Call cut(slug, mode="draft"), share studioUrl for approval, then call deliver with that cutHash and the resolution the user chose.',
            );
          }
        }

        const res = await deliverCut({
          projectDir: dir,
          cutHash: args.cutHash,
          resolution: args.resolution,
          profile: args.profile,
          outPath: safeOut,
        });
        return okResult({
          ok: true,
          outPath: res.outPath,
          probe: res.probe,
          nextStepHint:
            "Final delivery complete. If this film's style isn't saved yet, ask the user whether they want to save its theme (colors, fonts, Blender visualization, voice, explaining style) as a reusable template via template_save for another video in this series.",
          stage_timings_ms: res.stageTimingsMs,
        });
      } catch (err) {
        return errResult('deliver', err, t0);
      }
    },
  );
}
