/** Durable, single GPU queue. Run with npm run jobs -- <action> <slug> [id]. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { REPO_ROOT, getProjectDir, StorySchema, planStory, resolveBlenderBin, resolveFfmpegBin, TimelineSchema } from '@local-montage/shared';
import { commitCut, computeTimelineLayout, deliverCut, findLatestCut, freezeCut, getCutManifestForRef,
  probeMedia, runCut, sharedBlenderClient } from '@local-montage/compositor';


const [action, slug, arg, resolution] = process.argv.slice(2);
if (!/^[\w-]+$/.test(slug || '') || !slug) throw Error('Expected project slug');
const project = getProjectDir(slug);
const jobs = path.join(project, '.montage/tmp/jobs');
const read = (p:string) => JSON.parse(fs.readFileSync(p,'utf8'));
const write = (p:string, v:unknown) => {
  const tmp = p+'.'+randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(v,null,2));
  fs.renameSync(tmp,p);
};
const timeline = TimelineSchema.parse(read(path.join(project,'timeline.json')));
const storyFile=path.join(project,'story.json');
if(fs.existsSync(storyFile) && ['submit','estimate'].includes(action)) timeline.tracks.video=planStory(timeline,StorySchema.parse(read(storyFile))).video;
fs.mkdirSync(jobs,{recursive:true});
const slot = path.join(REPO_ROOT,'.tools','render-slot');
fs.mkdirSync(path.dirname(slot),{recursive:true});
const env = () => {
  const identity = (file:string|null) => file ? [file,fs.statSync(file).size,fs.statSync(file).mtimeMs] : null;
  const hash = createHash('sha256');
  const root = path.join(REPO_ROOT,'packages/blender-worker');
  for (const f of fs.readdirSync(root,{recursive:true,encoding:'utf8'}).sort()) {
    if(f.endsWith('.py')) hash.update(f).update(fs.readFileSync(path.join(root,f)));
  }
  return { node:process.version, platform:process.platform, blender:identity(resolveBlenderBin()),
    ffmpeg:identity(resolveFfmpegBin()), worker:hash.digest('hex') };
};
const alive = (pid:number) => {
  if(!pid) return false;
  try { process.kill(pid,0); return true; } catch(e:any) { return e.code !== 'ESRCH'; }
};
const approval = (hash:string) => path.join(project,'.montage/cuts',hash,'approval.json');
const id = ['submit','deliver'].includes(action) ? randomUUID() : arg;
const log = console.log;
async function main(){
  if(action==='list') return fs.readdirSync(jobs).filter(f=>f.endsWith('.json')).map(f=>read(path.join(jobs,f)));
  if(action==='estimate'){
    const prior = findLatestCut(project,['draft']);
    const seconds = computeTimelineLayout(timeline).totalDurationSec;
    const estimate = prior ? seconds * prior.stageTimingsMs.total_ms / (1000*prior.durationSec) : null;
    return {seconds, frames: Math.round(seconds*timeline.project.fps), prior:prior?.hash,
      estimatedSeconds:estimate, energyKwh:estimate == null || !arg ? null : estimate*Number(arg)/3600000,
      energyCost:estimate == null || !arg || !resolution ? null : estimate*Number(arg)*Number(resolution)/3600000};
  }
  if(action==='approve'){
    const draft = getCutManifestForRef(project,arg);
    if(!draft || draft.mode!=='draft' || !['1080p','4k'].includes(resolution)) throw Error('Expected draft hash and chosen resolution');
    const record = {hash:draft.hash, resolution, approvedAt:new Date().toISOString()};
    write(approval(draft.hash),record);
    return record;
  }
  if(!id || !/^[a-f0-9-]{36}$/.test(id)) throw Error('Expected job UUID');
  const file = path.join(jobs,id+'.json');
  const control = file+'.control';
  if(action==='submit'||action==='deliver'){
    let hash:string;
    if(action==='deliver'){
      const draft = getCutManifestForRef(project,arg);
      if(!draft || draft.mode!=='draft') throw Error('Expected approved draft');
      const record = read(approval(draft.hash));
      if(record.hash!==draft.hash || record.resolution!==resolution || !['1080p','4k'].includes(resolution)) throw Error('Approval mismatch');
      hash=draft.hash;
    }else{
      for(const item of [...timeline.tracks.video,...timeline.tracks.overlays,...timeline.tracks.audio,...timeline.cues,...timeline.textures]){
        for(const p of ['sourcePath' in item?item.sourcePath:item.filePath,'outputPath' in item?item.outputPath:null]){
          if(p && (path.isAbsolute(p)||path.relative(project,path.resolve(project,p)).startsWith('..'))) throw Error('Import external file before queuing: '+p);
        }
      }
      hash=freezeCut(project,'Snapshot for draft '+id);
    }
    write(file,{id,slug,hash,delivery:action==='deliver',resolution,environment:env(),state:'queued',created:Date.now()});
  }
  const job = read(file);
  const save = (state:string, data:object={}) => write(file,Object.assign(job,data,{state,updated:Date.now()}));
  if(action==='status') return {...job,alive:alive(job.pid)};
  if(action==='logs') return fs.readFileSync(file+'.log','utf8').slice(-8000);
  if(action==='pause'||action==='cancel'){
    if(['done','cancelled'].includes(job.state)) throw Error('Job already finished');
    write(control,action);
    if(!alive(job.pid)) save(action==='pause'?'paused':'cancelled');
    return {id,requested:action};
  }
  if(!['run','submit','resume','retry','deliver'].includes(action)) throw Error('Unknown action');
  if(job.state==='done'||job.state==='cancelled'||(alive(job.pid)&&job.pid!==process.pid)) throw Error('Job already active or complete');
  if(action!=='run'){
    fs.rmSync(control,{force:true});
    const fd = fs.openSync(file+'.log','a');
    const child = spawn(process.execPath,[...process.execArgv,process.argv[1],'run',slug,id],
      {detached:true,windowsHide:true,stdio:['ignore',fd,fd],cwd:REPO_ROOT});
    fs.closeSync(fd);
    child.unref();
    return {id,hash:job.hash,pid:child.pid};
  }
  const check = () => { if(fs.existsSync(control)) throw Error(read(control)); };
  const snapshot = path.join(jobs,id);
  let held=false;
  try {
    save('waiting',{pid:process.pid,error:null});
    while(!held){
      check();
      try { fs.writeFileSync(slot,String(process.pid),{flag:'wx'}); held=true; }
      catch(e:any){
        if(e.code!=='EEXIST') throw e;
        const pid=Number(fs.readFileSync(slot,'utf8'));
        if(pid && !alive(pid)) fs.rmSync(slot,{force:true});
        else await new Promise(r=>setTimeout(r,1000));
      }
    }
    if(JSON.stringify(job.environment)!==JSON.stringify(env())) throw Error('Environment changed since submit');
    save('running');
    const onProgress=(step:number,total:number,message:string)=>{log(message);save('running',{step,total,message});check();};
    if(job.delivery){
      const result=await deliverCut({projectDir:project,cutHash:job.hash,resolution:job.resolution,onProgress});
      save('done',{outPath:result.outPath,probe:result.probe});
    }else{
      const git = (...args:string[])=>execFileSync('git',args,{cwd:project,env:{...process.env,GIT_INDEX_FILE:file+'.index'}});
      fs.mkdirSync(snapshot,{recursive:true});
      git('read-tree',job.hash);
      git('checkout-index','--all','--force','--prefix='+snapshot.replaceAll('\\','/')+'/');
      const frozen=TimelineSchema.parse(read(path.join(snapshot,'timeline.json')));
      const result=await runCut({projectDir:snapshot,cacheDirRoot:project,audioCacheRoot:project,commit:false,
        onProgress});
      check();
      const probe=await probeMedia(result.mp4Path);
      const cut=commitCut(project,{...result,...probe,message:'Queued draft',mode:'draft',frozenHash:job.hash,
        renderedMp4Path:result.mp4Path});
      for(const asset of ['picks.json','review']){
        const src=path.join(path.dirname(result.mp4Path),asset);
        if(fs.existsSync(src)) fs.cpSync(src,path.join(path.dirname(cut.mp4Path),asset),{recursive:true});
      }
      const review=result.review && 'reportPath' in result.review ? { ...result.review, reportPath:path.join(path.dirname(cut.mp4Path),'review/review.json'), sheets:result.review.sheets.map(f=>path.join(path.dirname(cut.mp4Path),'review',path.basename(f))) } : result.review;
      save('done',{outPath:cut.mp4Path,review});
      fs.rmSync(snapshot,{recursive:true,force:true});
    }
  }catch(e){
    const state=fs.existsSync(control)?(read(control)==='pause'?'paused':'cancelled'):'failed';
    save(state,{error:String(e)});
    if(state==='failed') throw e;
  }finally{
    await sharedBlenderClient.shutdown();
    if(held) fs.rmSync(slot,{force:true});
  }
  return job;
}
main().then(log).catch(e=>{console.error(e);process.exitCode=1;});
