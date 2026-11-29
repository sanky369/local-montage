import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { NormalizedBBoxSchema, NoteSchema, type Note } from '@local-montage/shared';
import {
  drawAnnotationOnFramePng,
  extractCroppedRegionPng,
  extractExactFramePng,
  getCutDir,
  resolveCutHash,
} from '@local-montage/compositor';
import {
  errResult,
  okResult,
  pngToPreviewImageBlock,
  readProjectConfig,
  resolveExistingProjectDir,
  type McpContentBlock,
} from '../helpers.js';

function loadNotes(projectDir: string): Note[] {
  const notesPath = path.join(projectDir, '.montage', 'notes.json');
  if (!fs.existsSync(notesPath)) return [];
  const raw = JSON.parse(fs.readFileSync(notesPath, 'utf8'));
  return z.array(NoteSchema).parse(raw);
}

function saveNotes(projectDir: string, notes: Note[]): void {
  const notesPath = path.join(projectDir, '.montage', 'notes.json');
  fs.mkdirSync(path.dirname(notesPath), { recursive: true });
  fs.writeFileSync(notesPath, JSON.stringify(notes, null, 2), 'utf8');
}

export function registerNotesTools(server: McpServer): void {
  server.registerTool(
    'notes_list',
    {
      description: 'List frame-pinned review notes from the Browser Studio, returning timestamp, frame, normalized bbox, text, AND inline base64 PNGs of both full frames and cropped target regions.',
      inputSchema: z.object({
        slug: z.string(),
        status: z.enum(['open', 'resolved', 'all']).default('open'),
        limit: z.number().int().min(1).max(50).default(10),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const all = loadNotes(dir);
        const filtered = (args.status === 'all' ? all : all.filter((n) => n.status === args.status)).slice(0, args.limit);

        const images: McpContentBlock[] = [];
        for (const n of filtered) {
          const fullBlk = await pngToPreviewImageBlock(n.fullFramePath, 960);
          const cropBlk = await pngToPreviewImageBlock(n.cropFramePath, 960);
          if (fullBlk) images.push(fullBlk);
          if (cropBlk) images.push(cropBlk);
        }

        return okResult(
          {
            ok: true,
            count: filtered.length,
            totalMatching: args.status === 'all' ? all.length : all.filter((n) => n.status === args.status).length,
            notes: filtered,
            imageOrderHint: 'Each note contributes [annotatedFullFramePng, croppedRegionPng] in order.',
            stage_timings_ms: { total_ms: Date.now() - t0 },
          },
          images,
        );
      } catch (err) {
        return errResult('notes_list', err, t0);
      }
    },
  );

  server.registerTool(
    'notes_create',
    {
      description: 'Create a frame-pinned review note on a cut programmatically (extracting exact frame + cropped PNGs).',
      inputSchema: z.object({
        slug: z.string(),
        cutHash: z.string().min(1),
        frame: z.number().int().nonnegative(),
        shape: z.enum(['rect', 'ellipse']).default('rect'),
        bbox: NormalizedBBoxSchema,
        text: z.string().min(1),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const cfg = readProjectConfig(dir);
        const resolvedHash = resolveCutHash(dir, args.cutHash);
        const mp4Path = path.join(getCutDir(dir, resolvedHash), 'cut.mp4');
        if (!fs.existsSync(mp4Path)) {
          throw new Error(`Cut MP4 not found for hash ${resolvedHash}`);
        }

        const noteId = `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const notesImgDir = path.join(dir, '.montage', 'notes');
        fs.mkdirSync(notesImgDir, { recursive: true });
        const rawFramePath = path.join(notesImgDir, `${noteId}_raw.png`);
        const fullFramePath = path.join(notesImgDir, `${noteId}_full.png`);
        const cropFramePath = path.join(notesImgDir, `${noteId}_crop.png`);

        await extractExactFramePng(mp4Path, args.frame, cfg.fps, rawFramePath);
        await extractCroppedRegionPng(rawFramePath, args.bbox, cropFramePath, 0.15);
        await drawAnnotationOnFramePng(rawFramePath, args.bbox, args.shape, fullFramePath);
        fs.rmSync(rawFramePath, { force: true });

        const note: Note = NoteSchema.parse({
          id: noteId,
          cutHash: resolvedHash,
          timestampSec: Number((args.frame / cfg.fps).toFixed(4)),
          frame: args.frame,
          shape: args.shape,
          bbox: args.bbox,
          text: args.text,
          status: 'open',
          fullFramePath,
          cropFramePath,
          createdAt: new Date().toISOString(),
        });

        const existing = loadNotes(dir);
        existing.unshift(note);
        saveNotes(dir, existing);

        return okResult({ ok: true, note, stage_timings_ms: { total_ms: Date.now() - t0 } });
      } catch (err) {
        return errResult('notes_create', err, t0);
      }
    },
  );

  server.registerTool(
    'notes_resolve',
    {
      description: 'Mark specified frame-pinned notes as resolved with the new cut commit hash.',
      inputSchema: z.object({
        slug: z.string(),
        noteIds: z.array(z.string()).min(1),
        resolvedInCutHash: z.string().min(1),
      }),
    },
    async (args) => {
      const t0 = Date.now();
      try {
        const dir = resolveExistingProjectDir(args.slug);
        const notes = loadNotes(dir);
        const idSet = new Set(args.noteIds);
        const now = new Date().toISOString();
        const updated: string[] = [];

        for (const n of notes) {
          if (idSet.has(n.id)) {
            n.status = 'resolved';
            n.resolvedInCutHash = args.resolvedInCutHash;
            n.resolvedAt = now;
            updated.push(n.id);
          }
        }
        saveNotes(dir, notes);

        return okResult({
          ok: true,
          resolvedIds: updated,
          resolvedInCutHash: args.resolvedInCutHash,
          stage_timings_ms: { total_ms: Date.now() - t0 },
        });
      } catch (err) {
        return errResult('notes_resolve', err, t0);
      }
    },
  );
}
