/** Convert a checked recording to editable Rhubarb cues, or validate a hand-edited JSON export. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getProjectDir } from '@local-montage/shared';
import { mediaPath, readEdit, checkRecording } from '@local-montage/compositor';
import { z } from 'zod';
const [slug, id, manual] = process.argv.slice(2);
const dir = getProjectDir(
  z
    .string()
    .regex(/^[\w-]+$/)
    .parse(slug),
);
const script = readEdit(dir).timeline.script;
const line = script?.lines.find((l) => l.id === id);
if (!script || !line) throw Error('Choose an aligned script line');
await checkRecording(dir, line);
const output = manual
  ? fs.readFileSync(mediaPath(dir, manual), 'utf8')
  : execFileSync(
      process.env.RHUBARB_BIN || 'rhubarb',
      [
        '-f',
        'json',
        '-r',
        /^en(-|$)/i.test(script.locale) ? 'pocketSphinx' : 'phonetic',
        mediaPath(dir, line.filePath),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 8e6 },
    );
const { mouthCues } = z
  .object({
    mouthCues: z
      .array(
        z.object({
          start: z.number().nonnegative(),
          end: z.number().positive(),
          value: z.string().regex(/^[A-HX]$/),
        }),
      )
      .min(1),
  })
  .parse(JSON.parse(output));
let previous = 0;
for (const cue of mouthCues) {
  if (cue.start < previous || cue.end <= cue.start || cue.end > line.durationSec + 0.01)
    throw Error('Invalid mouth cue ' + JSON.stringify(cue));
  previous = cue.end;
}
const target = path.join(dir, 'assets', 'dialogue', line.id + '-' + line.sha256.slice(0, 12) + '.json');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(
  target,
  JSON.stringify({ sha256: line.sha256, leadFrames: line.leadFrames, mouthCues }, null, 2) + '\n',
  { flag: 'wx' },
);
console.log(target);
