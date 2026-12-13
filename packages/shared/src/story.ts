import { z } from 'zod';
import type { Timeline } from './schemas.js';

const id = z.string().regex(/^[\w-]+$/);
const point = z.tuple([z.number(), z.number(), z.number()]);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const entity = z.object({
  id, object: z.string().min(1), role: z.string(), color: color.optional(),
  offset: point.default([0,0,0]), scale: z.number().positive().default(1), hidden: z.boolean().default(false),
  parent: id.optional(),
});
export const StorySchema = z.object({
  version: z.literal(1).default(1),
  brief: z.string(), audience: z.string(), palette: z.array(color), style: z.string(),
  shots: z.array(z.object({
    id, intent: z.string(), transcript: z.string(), stage: z.enum(['planned','blocked','review','revise','accepted']).default('planned'),
    takes: z.array(z.string()).min(1), take: z.number().int().nonnegative().default(0),
    entities: z.array(entity).default([]),
    beats: z.array(z.object({ sec:z.number().nonnegative(), action:z.string(), target:id.optional() })).default([]),
    camera: z.object({ subjects:z.array(id).min(1), direction:point, margin:z.number().min(0).max(.45) }).optional(),
  })),
});
export type Story = z.infer<typeof StorySchema>;

export function newStory(t:Timeline):Story {
  return StorySchema.parse({ brief:t.project.title, audience:'General', style:'', palette:[],
    shots:t.tracks.video.map(v=>({id:v.id, intent:v.id, transcript:'', takes:[v.sourcePath]})) });
}

export function planStory(t:Timeline, story:Story) {
  const clips = new Map(t.tracks.video.map(v=>[v.id,v]));
  const continuity = new Map<string,string>();
  const warnings:string[] = [];
  if(clips.size !== story.shots.length || new Set(story.shots.map(s=>s.id)).size !== clips.size)
    throw Error('Storyboard must cover every clip exactly once');
  const video = story.shots.map(s=>{
    const v=clips.get(s.id);
    if (!v || !s.takes[s.take]) throw Error('Unknown clip or take: '+s.id);
    const ids = new Map(s.entities.map(e=>[e.id,e]));
    if(ids.size!==s.entities.length) throw Error('Duplicate entity in '+s.id);
    for(const e of s.entities){
      let p=e;
      const seen=new Set<string>();
      while(p.parent){
        if(!ids.has(p.parent)||seen.has(p.parent)) throw Error('Invalid parent chain in '+s.id);
        seen.add(p.parent);
        p=ids.get(p.parent)!;
      }
      const signature=JSON.stringify([e.role,e.color,e.scale]);
      if(continuity.has(e.id) && continuity.get(e.id)!==signature) warnings.push(s.id+': check continuity of '+e.id);
      continuity.set(e.id,signature);
    }
    if(s.camera?.subjects.some(k=>!ids.has(k))) throw Error('Missing camera subject in '+s.id);
    s.beats.forEach((beat,i)=>{
      if(beat.sec>=v.durationSec || (beat.target && !ids.has(beat.target)) || (i && beat.sec<s.beats[i-1].sec))
        throw Error('Invalid beat in '+s.id+' at '+beat.sec+'s');
    });
    return {...v,sourcePath:s.takes[s.take]};
  });
  return {video,warnings};
}
