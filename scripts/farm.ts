/** Trusted offline draft workers. Use identical projects and a shared cache root. */
import path from 'node:path';
import fs from 'node:fs';
import {getProjectDir,TimelineSchema,StorySchema,planStory} from '@local-montage/shared';
import {runCut,renderOrFetchShot,sharedBlenderClient} from '@local-montage/compositor';

const [slug,shared,part,total]=process.argv.slice(2);
if (!slug || !/^[\w-]+$/.test(slug) || !shared) throw Error('Expected slug, shared directory, worker number and count or assemble');
const projectDir=getProjectDir(slug);
const cacheDirRoot=path.resolve(shared,slug);
const timeline=TimelineSchema.parse(JSON.parse(fs.readFileSync(path.join(projectDir,'timeline.json'),'utf8')));
const board=path.join(projectDir,'story.json');
if(fs.existsSync(board)) timeline.tracks.video=planStory(timeline,StorySchema.parse(JSON.parse(fs.readFileSync(board,'utf8')))).video;
try {
  if(part==='assemble'){
    console.log(await runCut({projectDir,cacheDirRoot,mode:'draft'}));
  }else{
    const n=Number(total),k=Number(part);
    if(!Number.isInteger(n)||!Number.isInteger(k)||k<1||k>n) throw Error('Use 1-based shard numbers');
    if(timeline.textures.length) throw Error('Texture graphs must render on the coordinator');
    const shots=timeline.tracks.video.filter(v=>['blender','manim','hyperframes'].includes(v.type));
    for(const [i,clip] of shots.entries()){
      if(i%n!==k-1) continue;
      const res=await renderOrFetchShot({projectDir,cacheRoot:cacheDirRoot,timeline,clip,mode:'draft',blender:sharedBlenderClient});
      console.log(clip.id,res.hash,res.cacheHit?'cached':'rendered');
    }
  }
}finally{await sharedBlenderClient.shutdown()}
