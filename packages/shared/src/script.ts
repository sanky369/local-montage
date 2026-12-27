import { z } from 'zod';

const id = z.string().regex(/^[\w-]+$/);
const frames = z.number().int();
/** `edge` is the default side of a word: bindings start on it, `until` ends on it. */
const anchor = (edge: 'start' | 'end') =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('shot'), shot: id }),
    z.object({ kind: z.literal('word'), line: id, word: id, edge: z.enum(['start', 'end']).default(edge) }),
    z.object({ kind: z.literal('absolute'), frame: frames.nonnegative() }),
  ]);
export const WordSchema = z
  .object({
    id,
    confidence: z.number().min(0).max(1).optional(),
    pronunciation: z.string().optional(),
    word: z.string().trim().min(1),
    start: z.number().nonnegative(),
    end: z.number().positive(),
  })
  .strict();
export const LineSchema = z
  .object({
    id,
    shot: id,
    text: z.string().trim().min(1),
    filePath: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    durationSec: z.number().positive(),
    leadFrames: frames.nonnegative().default(0),
    tailFrames: frames.nonnegative().default(0),
    fit: z.enum(['extend', 'exact', 'locked']).default('extend'),
    words: z.array(WordSchema).min(1),
    chapter: z.string().optional(),
  })
  .strict();
export const BindingSchema = z
  .object({
    track: z.enum(['overlay', 'audio', 'cue', 'event', 'chapter']),
    id,
    anchor: anchor('start'),
    offsetFrames: frames.default(0),
    /** Overlays only: where it ends. A shot means the end of that shot, a word the end of that word. */
    until: anchor('end').optional(),
    untilOffsetFrames: frames.default(0),
    lockFrame: frames.nonnegative().optional(),
    label: z.string().optional(),
  })
  .strict();
export const ScriptSchema = z
  .object({
    version: z.literal(1).default(1),
    locale: id.default('en'),
    lines: z.array(LineSchema),
    bindings: z.array(BindingSchema).default([]),
    claims: z
      .array(
        z.object({
          id,
          shot: id,
          statement: z.string().min(1),
          source: z.string().min(1),
          event: id.optional(),
          assumptions: z.array(z.string()).optional(),
          units: z.string().optional(),
          calculation: z
            .object({
              op: z.enum(['sum', 'product', 'mean', 'ratio']),
              inputs: z.array(z.number()).min(1),
              decimals: z.number().int().min(0).max(12).optional(),
              expected: z.number(),
              tolerance: z.number().nonnegative().default(1e-8),
            })
            .optional(),
        }),
      )
      .default([]),
    reviewRegions: z
      .array(
        z.object({
          shot: id,
          entity: id,
          kind: z.enum(['label', 'subject', 'hold']),
          box: z.tuple([
            z.number().min(0).max(1),
            z.number().min(0).max(1),
            z.number().positive().max(1),
            z.number().positive().max(1),
          ]),
          first: frames.nonnegative().default(0),
          last: frames.nonnegative().optional(),
          minContrast: z.number().min(1).default(3),
        }),
      )
      .default([]),
    continuity: z
      .array(
        z.object({
          shot: id,
          entity: id,
          direction: z.enum(['left', 'right', 'still']).optional(),
          eyeline: z.string().optional(),
          state: z.string().optional(),
          light: z.string().optional(),
          size: z.number().positive().optional(),
          intentional: z.boolean().optional(),
        }),
      )
      .optional(),
    credits: z.array(z.string()).default([]),
    lesson: z
      .object({ question: z.string(), misconception: z.string(), demonstration: z.string(), transfer: z.string() })
      .optional(),
  })
  .strict();
export type Script = z.infer<typeof ScriptSchema>;
export type Line = z.infer<typeof LineSchema>;
