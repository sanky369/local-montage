/** Create a separate editable aspect/locale/short-form variant. Never publish or inherit approvals. */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  getProjectDir,
  TimelineSchema,
  StorySchema,
  ScriptSchema,
  AspectRatioSchema,
  newStory,
} from '@local-montage/shared';
import { resolveEdit, writeEdit, checkRecording } from '@local-montage/compositor';

const [src, recipe] = process.argv.slice(2);
const id = z.string().regex(/^[\w-]+$/);
const read = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const source = getProjectDir(id.parse(src));
const spec = z
  .object({
    slug: id,
    title: z.string().min(1),
    aspect: AspectRatioSchema,
    shots: z.array(id).min(1).optional(),
    responsive: z.array(id).default([]),
    labels: z.record(id, z.string().min(1)).default({}),
    sources: z.record(id, z.string()).default({}),
    script: ScriptSchema.optional(),
    keepAbsolute: z.array(z.string()).default([]),
    promise: z.string().min(1),
    opening: z.string().min(1),
    payoff: z.string().min(1),
  })
  .strict()
  .parse(read(recipe));
const dest = getProjectDir(spec.slug);
if (fs.existsSync(dest)) throw Error('Choose a new variant slug');
const t = TimelineSchema.parse(read(path.join(source, 'timeline.json')));
const board = path.join(source, 'story.json');
const story = fs.existsSync(board) ? StorySchema.parse(read(board)) : newStory(t);
const ids = spec.shots ?? story.shots.map((s) => s.id);
const selected = new Set(ids);
if (selected.size !== ids.length) throw Error('Duplicate selection');
const dimensions = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] };
const [width, height] = dimensions[spec.aspect];
const changedAspect = t.project.aspect !== spec.aspect;
t.project = { ...t.project, width, height, aspect: spec.aspect, slug: spec.slug, title: spec.title };
story.brief = spec.promise;
story.shots = ids.map((key) => {
  const s = story.shots.find((s) => s.id === key);
  if (!s) throw Error('Missing shot ' + key);
  const replacement = spec.sources['video_' + key];
  if (replacement) {
    s.takes = [replacement];
    s.take = 0;
  }
  s.stage = 'planned';
  return s;
});
t.tracks.video = t.tracks.video.filter((v) => selected.has(v.id));
if (t.tracks.video.length !== ids.length) throw Error('Story and timeline differ');
if (spec.shots) delete t.tracks.video.find((v) => v.id === ids[0])!.transitionIn;
const retain = new Set(spec.keepAbsolute);
if (spec.script) t.script = spec.script;
if (t.script) {
  const script = t.script;
  script.lines = script.lines.filter((l) => selected.has(l.shot));
  const kept = new Set(script.lines.map((l) => l.id));
  script.claims = script.claims.filter((c) => selected.has(c.shot));
  script.continuity = script.continuity?.filter((c) => selected.has(c.shot));
  script.reviewRegions = script.reviewRegions.filter((r) => selected.has(r.shot));
  script.bindings = script.bindings.filter((b) => {
    const a = b.anchor;
    const key = b.track + '/' + b.id;
    const include =
      a.kind === 'word'
        ? kept.has(a.line)
        : a.kind === 'shot'
          ? selected.has(a.shot)
          : !spec.shots || retain.has(key);
    if (include) retain.add(key);
    return include;
  });
  for (const s of story.shots) s.transcript = script.lines.find((l) => l.shot === s.id)?.text ?? s.transcript;
}
if (spec.shots) {
  t.tracks.audio = t.tracks.audio.filter((a) => retain.has('audio/' + a.id));
  t.cues = t.cues.filter((a) => retain.has('cue/' + a.id));
  t.tracks.overlays = t.tracks.overlays.filter((a) => retain.has('overlay/' + a.id));
}
for (const o of t.tracks.overlays) o.sourcePath = spec.sources['overlay_' + o.id] ?? o.sourcePath;
const edit = resolveEdit(t, story);
const pages = new Map<string, string>();
const used = new Set<string>();
for (const v of [...edit.timeline.tracks.video, ...edit.timeline.tracks.overlays]) {
  const key = (edit.timeline.tracks.video.some((c) => c === v) ? 'video_' : 'overlay_') + v.id;
  const adaptive = spec.responsive.includes(key);
  if (changedAspect && v.type === 'hyperframes' && !spec.sources[key] && !adaptive)
    throw Error('Specify reflowed HTML in sources.' + key);
  if (
    !/^(assets|shots)[\\/]/.test(v.sourcePath) ||
    path.relative(source, path.resolve(source, v.sourcePath)).startsWith('..')
  )
    throw Error('Variant media must be under assets or shots: ' + v.sourcePath);
  if (!fs.existsSync(path.resolve(source, v.sourcePath))) throw Error('Missing source ' + v.sourcePath);
  if (adaptive) {
    if (v.type !== 'hyperframes') throw Error('Responsive entries require HTML ' + key);
    const file = path.join(v.sourcePath, 'index.html');
    const html = fs.readFileSync(path.join(source, file), 'utf8');
    if (!html.includes('data-montage-responsive')) throw Error('Declare data-montage-responsive on ' + file);
    const localized = html
      .replace(
        /data-(width|height)=["']\d+["']/g,
        (_, axis) => 'data-' + axis + '="' + (axis === 'width' ? width : height) + '"',
      )
      .replace(/\{\{label:([\w-]+)\}\}/g, (_, id) => {
        if (!Object.hasOwn(spec.labels, id)) throw Error('Missing translated label ' + id);
        used.add(id);
        return spec.labels[id]
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;')
          .replaceAll("'", '&#39;');
      });
    pages.set(file, localized);
  }
}
for (const tex of t.textures)
  if (tex.dependsOnShotId && !selected.has(tex.dependsOnShotId))
    throw Error('Include texture producer ' + tex.dependsOnShotId);
for (const a of [...edit.timeline.tracks.audio, ...edit.timeline.cues]) {
  if (a.filePath && (!/^(assets|shots)[\\/]/.test(a.filePath) || !fs.existsSync(path.resolve(source, a.filePath))))
    throw Error('Missing variant audio ' + a.filePath);
}
for (const line of t.script?.lines ?? []) await checkRecording(source, line);
for (const key of Object.keys(spec.labels)) if (!used.has(key)) throw Error('Unused label ' + key);
fs.mkdirSync(dest);
for (const name of ['shots', 'assets']) {
  const p = path.join(source, name);
  if (fs.existsSync(p))
    fs.cpSync(p, path.join(dest, name), {
      recursive: true,
      filter: (f) => !['.hyperframes', '__pycache__', 'node_modules'].includes(path.basename(f)),
    });
}
for (const [file, html] of pages) fs.writeFileSync(path.join(dest, file), html);
for (const [name, obj] of Object.entries({ project: t.project, timeline: t, story, variant: spec }))
  fs.writeFileSync(path.join(dest, name + '.json'), JSON.stringify(obj, null, 2));
writeEdit(path.join(dest, '.montage/tmp/preview'), edit);
console.log(
  JSON.stringify({
    dest,
    shots: edit.shots,
    warnings: edit.warnings,
    review: 'Review framing, translated text, absolute tracks and voice before the new draft.',
  }),
);
