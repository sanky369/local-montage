import React, {useEffect, useState} from 'react';
import type {Story} from '@local-montage/shared';

type Shot = Story['shots'][number];
type Data = {cutEdit?:{shots:{clipId:string;startSec:number}[];events:Record<string,{id:string;sec:number}[]>;timeline:{script?:{lines:{shot:string;text:string}[]}}},story:Story, revision:string, warnings:string[], qa?:{
  advisories?:{clipId:string;first:number;last:number;kind:string;detail:string}[],sheets:string[], shots:{clipId:string,start:number,sheet:number,row:number,frames:number[]}[], findings:{clipId:string,first:number,last:number,kind:string}[]
}, picks:{clipId:string,startSec:number,endSec:number,first:number,boxes:Record<number,[string,number,number,number,number,number][]>}[]};
type Props = {url:string, fps:number, seek:(sec:number)=>void, point?:{x:number,y:number,time:number}};

export function Board({url,fps,seek,point}:Props) {
  const [data,set] = useState<Data>();
  const [status,message] = useState('');
  const [selected,select] = useState('');
  const [target,pick] = useState('');
  const [command,type] = useState('');
  useEffect(()=>{
    const controller=new AbortController();
    fetch(url,{signal:controller.signal}).then(r=>r.json()).then(v=>v.error?message(v.error):set(v))
      .catch(e=>{if(!controller.signal.aborted)message(e.message)});
    return ()=>controller.abort();
  },[url]);
  useEffect(()=>{
    if(!point || !data) return;
    const {x,y,time}=point;
    const track=data.picks.find(t=>time>=t.startSec&&time<t.endSec);
    const boxes=track?.boxes[track.first+Math.floor((time-track.startSec)*fps)]??[];
    const hit=boxes.find(([,a,b,c,d])=>x>=a&&x<=c&&y>=b&&y<=d);
    if(track&&hit){ select(track.clipId);pick(hit[0]);message('Selected '+hit[0]); }
    else message('No tracked object here. Choose one from the list.');
  },[point]);
  if(!data) return <p className="text-xs">{status||'Loading storyboard…'}</p>;
  const {story,qa}=data;
  const shot=story.shots.find(s=>s.id===selected)??story.shots[0];
  if(!shot) return null;
  const entity=shot.entities.find(e=>e.id===target)??shot.entities[0];
  const preview=qa?.shots.find(r=>r.clipId===shot.id);
  const rows=qa?.shots.filter(r=>r.sheet===preview?.sheet).length??1;
  function edit(update:Partial<Shot>){
    set({...data!,story:{...story,shots:story.shots.map(s=>s===shot?{...s,...update}:s)}});
    message('Unsaved changes');
  }
  function apply(){
    const text=command.trim().toLowerCase();
    const update={...entity,offset:[...entity.offset] as [number,number,number]};
    if(text==='frame subject') return edit({camera:{subjects:[entity.id],margin:.12,direction:[0,-1,.2]}});
    if(text==='hide'||text==='show') update.hidden=text==='hide';
    else if(text==='larger'||text==='smaller') update.scale*=text==='larger'?1.2:1/1.2;
    else if(/^#[0-9a-f]{6}$/.test(text)) update.color=text;
    else if(['move left','move right','move up','move down'].includes(text)){
      update.offset[text==='move left'||text==='move right'?0:2]+=text==='move left'||text==='move down'?-.25:.25;
    }else return message('Use a listed command or #RRGGBB.');
    edit({entities:shot.entities.map(e=>e===entity?update:e)});
  }
  async function save(){
    try{
      const res=await fetch(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({story,revision:data!.revision})});
      const v=await res.json();
      if(!res.ok) throw Error(v.error);
      set(v);message('Saved. Re-cut the draft to see changes.');
    }catch(e:any){message(e.message)}
  }
  const input="w-full p-1.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-100";
  return <details open={!!point||undefined} className="text-xs text-zinc-300 border-b border-zinc-700 pb-3">
    <summary className="cursor-pointer font-semibold py-1 text-cyan-200">Storyboard · {story.shots.length} shots</summary>
    <div className="space-y-2 mt-2">
      <select aria-label="Shot" className={input} value={shot.id} onChange={e=>{
        select(e.target.value);pick('');
        const row=qa?.shots.find(r=>r.clipId===e.target.value);if(row)seek(row.start/fps);
      }}>{story.shots.map(s=><option key={s.id} value={s.id}>{s.id} · {s.intent}</option>)}</select>
      {preview && qa && <>
        <div className="overflow-hidden rounded" style={{aspectRatio:'auto'}}>
          <img src={url+'/'+qa.sheets[preview.sheet]} alt={'Start, middle and end of '+shot.id}
            style={{width:'100%',clipPath:'inset('+(100*preview.row/rows)+'% 0 '+(100*(rows-preview.row-1)/rows)+'% 0)',
              transform:'translateY(-'+(100*preview.row/rows)+'%)',marginBottom:0}}
            onLoad={e=>{const el=e.currentTarget;el.parentElement!.style.aspectRatio=String(el.naturalWidth*rows/el.naturalHeight)}}/>
        </div>
        <div className="grid grid-cols-3 text-cyan-300">
          {preview.frames.map((f,i)=><button key={i} onClick={()=>seek(f/fps)}>{(f/fps).toFixed(2)}s</button>)}
        </div>
      </>}
      <label>Shot intent<input className={input} value={shot.intent} onChange={e=>edit({intent:e.target.value})}/></label>
      <label>Production stage<select className={input} value={shot.stage} onChange={e=>edit({stage:e.target.value as Shot['stage']})}>
        {['planned','blocked','review','revise','accepted'].map(s=><option key={s}>{s}</option>)}
      </select></label>
      {shot.beats.map((b,i)=><button key={i} disabled={!preview} className="block text-cyan-300" onClick={()=>seek((preview?.start??0)/fps+b.sec)}>
        +{b.sec.toFixed(2)}s · {b.action}</button>)}
      {data.cutEdit?.timeline.script?.lines.filter(l=>l.shot===shot.id).map(l=><p key={l.shot}>Recorded line · {l.text}</p>)}
      {data.cutEdit?.events[shot.id]?.map(e=><button className="block text-cyan-300" key={e.id}
        onClick={()=>seek((data.cutEdit?.shots.find(s=>s.clipId===shot.id)?.startSec??0)+e.sec)}>{e.id} · +{e.sec.toFixed(2)}s</button>)}
      <label>Transcript draft<textarea className={input} value={shot.transcript} onChange={e=>edit({transcript:e.target.value})}/></label>
      <select className={input} aria-label="Take" value={shot.take} onChange={e=>edit({take:Number(e.target.value)})}>
        {shot.takes.map((t,i)=><option key={i} value={i}>Take {i+1} · {t}</option>)}</select>
      {entity && <>
        <select aria-label="Subject" className={input} value={entity.id} onChange={e=>pick(e.target.value)}>
          {shot.entities.map(e=><option key={e.id} value={e.id}>{e.id} · {e.role}</option>)}</select>
        <p>Shift-click the video to pick a tracked subject. Try move left, larger, hide, show, frame subject or #RRGGBB.</p>
        <input className={input} placeholder="Edit selected subject" value={command} onChange={e=>type(e.target.value)}/>
        <button className="text-cyan-300 mr-4" onClick={apply}>Apply edit</button>
      </>}
      <button className="rounded bg-cyan-200 text-zinc-950 px-3 py-1" onClick={save}>Save story</button>
      <p role="status">{status}</p>
      {data.warnings.map((w,i)=><p key={i} className="text-amber-200">{w}</p>)}
      <h3>Cut review · {qa?qa.findings.length+' flags':'No scan'}</h3>
      {qa?.advisories?.map((a,i)=><button key={'tip'+i} title={a.detail} className="block text-sky-200"
        onClick={()=>seek(a.first/fps)}>{a.clipId} · {a.kind} · {(a.first/fps).toFixed(2)}s</button>)}
      {qa?.findings.map((f,i)=><button key={i} className="block text-amber-200" onClick={()=>seek(f.first/fps)}>
        {f.clipId} · {f.kind} · {f.first}–{f.last}</button>)}
    </div>
  </details>
}
