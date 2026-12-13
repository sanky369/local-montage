import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {REPO_ROOT} from '@local-montage/shared';
import {runFfmpeg,runCut,compileTimelineToMp4,probeMedia} from '@local-montage/compositor';
import {startStudioServer} from '../packages/studio-web/server/index.js';

const root=fs.mkdtempSync(path.join(REPO_ROOT,'.tools','board-test-'));
process.env.PROJECTS_ROOT=root;
const dir=path.join(root,'board');
fs.mkdirSync(dir);
const project={slug:'board',title:'Board test',fps:24,width:640,height:360};
const card=path.join(dir,'card.png');
await runFfmpeg(['-f','lavfi','-i','color=blue:s=640x360','-frames:v','1',card]);
const clip={id:'a',sourcePath:'card.png',type:'image' as const,durationSec:1};
fs.writeFileSync(path.join(dir,'project.json'),JSON.stringify(project));
fs.writeFileSync(path.join(dir,'timeline.json'),JSON.stringify({project,tracks:{video:[clip]}}));
const cut=await runCut({projectDir:dir});
const studio=await startStudioServer(0);
try{
  const address=studio.server.address();
  assert(address && typeof address!=='string');
  const url='http://127.0.0.1:'+address.port+'/api/projects/board/cuts/'+cut.manifest!.hash+'/board';
  const data:any=await (await fetch(url)).json();
  assert.equal(data.qa.decodedFrames,24);
  const sheet=await fetch(url+'/'+data.qa.sheets[0]);
  assert.equal(sheet.headers.get('content-type'),'image/png');
  assert((await sheet.arrayBuffer()).byteLength>100);
  data.story.shots[0].transcript='One';
  const save=()=>fetch(url,{method:'PUT',body:JSON.stringify(data)});
  assert.equal((await save()).status,200);
  assert.equal((await save()).status,409);
  assert.equal((await (await fetch(url)).json() as any).story.shots[0].transcript,'One');
  for(const profile of ['prores','dnxhr'] as const){
    const outPath=path.join(dir,profile+'.mov');
    await compileTimelineToMp4({...project,profile,outPath,videos:[{...clip,filePath:card}],overlays:[],audios:[],audioSampleRate:48000});
    const info=await probeMedia(outPath);
    assert.equal(info.codec,profile==='prores'?'prores':'dnxhd');
    assert(info.hasAudio);
  }
  console.log('Board, conflicts and MOV profiles passed');
}finally{
  await studio.close();
  fs.rmSync(root,{recursive:true,force:true});
}
