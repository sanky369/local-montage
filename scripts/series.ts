/** Batch episode creation and localized captions from a reviewed translation memory. */
import fs from 'node:fs';
import path from 'node:path';
import {getProjectDir,StorySchema,TimelineSchema,planStory} from '@local-montage/shared';
import {computeTimelineLayout} from '@local-montage/compositor';
import {z} from 'zod';
const [slug,file]=process.argv.slice(2);
if(!slug||!file||!/^[\w-]+$/.test(slug)) throw Error('Expected source project and episode list');
const src=getProjectDir(slug);
const episodes=z.array(z.object({
  slug:z.string().regex(/^[\w-]+$/),title:z.string().min(1),locale:z.string().regex(/^[\w-]+$/),
  translations:z.record(z.string(),z.string()),transcripts:z.record(z.string(),z.string()).default({}),
})).parse(JSON.parse(fs.readFileSync(file,'utf8')));
const read=(name:string)=>JSON.parse(fs.readFileSync(path.join(src,name),'utf8'));
const stamp=(seconds:number)=>new Date(Math.round(seconds*1000)).toISOString().slice(11,23);
for(const episode of episodes){
  const dir=getProjectDir(episode.slug);
  const t=TimelineSchema.parse(read('timeline.json'));
  const story=StorySchema.parse(read('story.json'));
  const config={...read('project.json'),slug:episode.slug,title:episode.title};
  t.project={...t.project,slug:episode.slug,title:episode.title};
  story.brief=episode.title;
  for(const shot of story.shots){
    shot.stage='planned';
    const text=episode.transcripts[shot.id]??t.script?.lines.find(l=>l.shot===shot.id)?.text??shot.transcript;
    if(text && !Object.hasOwn(episode.translations,text)) throw Error('Missing translation: '+text);
    shot.transcript=episode.translations[text]??'';
  }
  // Preserve the source layout for subtitle review, never reuse source-language alignment.
  if(t.script){
    const {resolveEdit}=await import('@local-montage/compositor');
    const original=resolveEdit(t,story).timeline;
    t.tracks=original.tracks;
    t.cues=original.cues;
    delete t.script;
  }else t.tracks.video=planStory(t,story).video;
  const layout=computeTimelineLayout(t);
  const cues=layout.videoIntervals.map((v,i)=>story.shots[i].transcript?
    stamp(v.startSec)+' --> '+stamp(Math.min(v.endSec,layout.videoIntervals[i+1]?.startSec??v.endSec))+'\n'+story.shots[i].transcript:'').filter(Boolean);
  // A new episode must explicitly supply its narration.
  t.tracks.audio=t.tracks.audio.filter(a=>a.type!=='voice');
  t.cues=t.cues.filter(a=>a.type!=='voice');
  fs.mkdirSync(dir);
  for(const name of ['shots','assets']){
    const source=path.join(src,name);
    if(fs.existsSync(source)) fs.cpSync(source,path.join(dir,name),{recursive:true,
      filter:p=>!['vo','.hyperframes','__pycache__','node_modules'].includes(path.basename(p))});
  }
  for(const [name,value] of Object.entries({project:config,timeline:t,story})){
    fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(value,null,2));
  }
  fs.writeFileSync(path.join(dir,episode.locale+'.vtt'),'WEBVTT\n\n'+cues.join('\n\n')+'\n');
  console.log(episode.slug,cues.length,'captions');
}
