import fs from 'node:fs';
import path from 'node:path';
import { getProjectDir, newStory, planStory, StorySchema, TimelineSchema } from '@local-montage/shared';
import { resolveEdit,computeTimelineLayout } from '@local-montage/compositor';

const [slug] = process.argv.slice(2);
if (!slug || !/^[\w-]+$/.test(slug)) throw Error('Expected a project slug');
const dir = getProjectDir(slug);
const file = path.join(dir,'story.json');
const t = TimelineSchema.parse(JSON.parse(fs.readFileSync(path.join(dir,'timeline.json'),'utf8')));
if(!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify(newStory(t),null,2),{flag:'wx'});
const story = StorySchema.parse(JSON.parse(fs.readFileSync(file,'utf8')));
const edit=resolveEdit(t,story);
const {warnings}=edit;
const layout=computeTimelineLayout(edit.timeline);
const out = path.join(dir,'.montage/tmp/board');
fs.mkdirSync(out,{recursive:true});
const esc = (s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const board = story.shots.map((shot,i)=>{
  const interval=layout.videoIntervals[i];
  const palette=story.palette.map(c=>'<i style="background:'+c+'"></i>').join('');
  const beats=[...shot.beats,...(edit.events[shot.id]??[]).map(e=>({sec:e.sec,action:e.id}))].sort((a,b)=>a.sec-b.sec).map(b=>'<li>'+ (interval.startSec+b.sec).toFixed(2)+'s '+esc(b.action)+'</li>').join('');
  return '<article>'+palette+'<small>'+interval.startSec.toFixed(2)+'s / '+esc(shot.stage)+'</small><h2>'+esc(shot.intent)+'</h2><p>'+esc(t.script?.lines.find(l=>l.shot===shot.id)?.text??shot.transcript)+'</p><p>'+esc(shot.entities.map(e=>e.role).join(' • '))+'</p><ol>'+beats+'</ol></article>';
}).join('');
fs.writeFileSync(path.join(out,'board.html'),'<!doctype html><meta charset="utf-8"><style>body{background:#ecebe6;color:#122432;font:16px system-ui;margin:4%}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}article{padding:24px;background:white;border-top:4px solid #203444}i{display:inline-block;width:20px;height:20px;margin-right:3px}small{float:right}</style><h1>'+esc(story.brief)+'</h1><p>'+esc(story.audience)+' · '+esc(story.style)+'</p><main>'+board+'</main>');
console.log({file,out,warnings,layout});
