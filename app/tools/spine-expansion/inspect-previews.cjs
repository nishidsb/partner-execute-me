'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const ROOT=path.resolve(__dirname,'../..');
const RENDER=path.join(__dirname,'render/output');
const OUT=path.join(__dirname,'reports/vision-review.json');
const ENDPOINT=process.env.SPINE_VISION_ENDPOINT||'http://127.0.0.1:11434/api/chat';
const MODEL=process.env.SPINE_VISION_MODEL||'qwen3-vl:4b';
const sha=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const targets=[];
for(const id of ['crf_skn_002_0001_01','crf_skn_002_0001_99','crf_skn_002_0002_01','crf_skn_002_0003_01','crf_skn_002_0004_01','crf_skn_002_0005_01','crf_skn_002_0006_01']) targets.push({id,tag:'setup'});
for(const id of ['crf_skn_002_0001_99','crf_skn_002_0005_01']) for(const tag of ['anim-0.25','anim-0.5','anim-0.75']) targets.push({id,tag});
async function main(){
  const report={schema:1,createdAt:new Date().toISOString(),endpoint:ENDPOINT,model:MODEL,scope:'local-only image requests to configured Ollama-compatible endpoint',uploads:false,results:[]};
  for(const item of targets){
    const image=path.join(RENDER,`${item.id}-${item.tag}.png`);
    if(!fs.existsSync(image)){report.results.push({...item,status:'missing',image});continue;}
    const bytes=fs.readFileSync(image);
    const prompt='Inspect this rendered Spine character image. Return concise JSON only with fields: visible_scene (literal visible appearance and pose), framing (crop/centering), suspected_render_defects (only visible defects such as clipping, missing limbs, transparent gaps, duplicated parts, severe deformities, or empty output; use [] if none), confidence (low/medium/high), limits (what cannot be judged from this single frame). Do not infer unseen views or claim a full animation passed.';
    try{
      const response=await fetch(ENDPOINT,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:MODEL,messages:[{role:'user',content:prompt,images:[bytes.toString('base64')]}],stream:false,think:false,options:{temperature:0,num_predict:384}}),signal:AbortSignal.timeout(180000)});
      const data=await response.json();
      const content=String(data.message?.content||'').trim();
      report.results.push({id:item.id,tag:item.tag,image,sha256:sha(image),status:response.ok&&content?'reviewed':'empty-or-error',httpStatus:response.status,content,thinkingOnly:!content&&!!data.message?.thinking,error:data.error||null});
      console.log(`${item.id} ${item.tag}: ${content?'content returned':data.message?.thinking?'thinking-only':'request error'}`);
    }catch(error){report.results.push({id:item.id,tag:item.tag,image,sha256:sha(image),status:'request-error',error:error.message});console.error(item.id,item.tag,error.message);}
    fs.writeFileSync(OUT,JSON.stringify(report,null,2)+'\n');
  }
  console.log(JSON.stringify({output:OUT,reviewed:report.results.filter(x=>x.status==='reviewed').length,total:report.results.length,failed:report.results.filter(x=>x.status!=='reviewed').length}));
  if(report.results.some(x=>x.status!=='reviewed'))process.exitCode=1;
}
main().catch(error=>{console.error(error);process.exitCode=1;});
