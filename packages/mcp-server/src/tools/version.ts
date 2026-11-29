import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  versionBlame,
  versionBranch,
  versionDiff,
  versionLog,
  versionRestore,
} from '@local-montage/compositor';
import {
  errResult,
  okResult,
  pngToPreviewImageBlock,
  resolveExistingProjectDir,
  type McpContentBlock,
} from '../helpers.js';

export function registerVersionTools(server: McpServer): void {
  server.registerTool(
    'version_log',
    {
      description: 'List Git-backed cut history (commit hash, branch, message, timestamp, duration, poster/MP4 paths).',
      inputSchema: z.object({
        slug: z.string(),
        limit: z.number().int().min(1).max(100).default(25),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const log = versionLog(dir, args.limit);
        return okResult({ ok: true, ...log, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('version_log', err, t0);
      }
    },
  );

  server.registerTool(
    'version_diff',
    {
      description: 'Compare two cut hashes: changed files, changed shots, and matching-timestamp PNG frame pairs.',
      inputSchema: z.object({
        slug: z.string(),
        hashA: z.string(),
        hashB: z.string(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const diff = await versionDiff(dir, args.hashA, args.hashB);
        const images: McpContentBlock[] = [];
        for (const pair of diff.framePairs) {
          const a = await pngToPreviewImageBlock(pair.pngA, 960);
          const b = await pngToPreviewImageBlock(pair.pngB, 960);
          if (a) images.push(a);
          if (b) images.push(b);
        }
        return okResult({ ok: true, ...diff, stage_timings_ms: { total_ms: Date.now() - t0 } }, images);
      } catch (err) {
        return errResult('version_diff', err, t0);
      }
    },
  );

  server.registerTool(
    'version_branch',
    {
      description: 'Create or switch a Git branch for exploring an alternative creative variant.',
      inputSchema: z.object({
        slug: z.string(),
        branch: z.string().min(1),
        createIfMissing: z.boolean().default(true),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const res = versionBranch(dir, args.branch, args.createIfMissing);
        return okResult({ ok: true, ...res, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('version_branch', err, t0);
      }
    },
  );

  server.registerTool(
    'version_restore',
    {
      description: 'Non-destructively restore an earlier cut commit onto a new commit on the current branch.',
      inputSchema: z.object({
        slug: z.string(),
        targetHash: z.string().min(1),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const res = versionRestore(dir, args.targetHash);
        return okResult({ ok: true, ...res, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('version_restore', err, t0);
      }
    },
  );

  server.registerTool(
    'version_blame',
    {
      description: 'Map any timestamp in a cut back to the shot file and Git commit that last changed it.',
      inputSchema: z.object({
        slug: z.string(),
        timestampSec: z.number().nonnegative(),
        cutHash: z.string().optional(),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const res = versionBlame(dir, args.timestampSec, args.cutHash);
        return okResult({ ok: true, ...res, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('version_blame', err, t0);
      }
    },
  );
}
