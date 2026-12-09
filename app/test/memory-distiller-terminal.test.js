'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const contract=require('../src/shared/memorySource.cjs'),{createExperienceDistiller}=require('../src/main/companion/experienceDistiller'),{createExperienceQueue}=require('../src/main/companion/experienceQueue')
function fixture(t){const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-memory-terminal-'));t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));const roleId='r',id='local-memory-terminal';const envelope=contract.create({workspace,roleId,jobId:id,policy:'utterance-only',sources:[{origin:'character-utterance',world:'utterance',subject:roleId,at:1,recordRef:'utterance:1',text:'我想多写一点故事，先保留这份初稿。'}]});const raw=JSON.stringify({proposals:[{kind:'memory',text:'想写故事',sourceRefs:[{source:'s1',quote:'我想多写一点故事'}]}]});return{workspace,roleId,id,envelope,raw,job:{id,workspace,roleId,text:envelope.sources[0].text,memorySourceRequired:1,memorySource:envelope}}}
test('actual experience distiller refuses missing, truncated, cancelled and unconfirmed local terminal proof before review',async t=>{
 for(const terminal of [undefined,{stopConfirmed:false,finishReason:'stop'},{stopConfirmed:true,finishReason:'length'},{stopConfirmed:true,finishReason:'stop',discarded:true}]){
  const w=fixture(t);let reviews=0;const preparations=[]
  const distill=createExperienceDistiller({chatOnce:async()=>({content:w.raw,...(terminal?{localTask:terminal}:{})}),enqueueReview:()=>{reviews++;return{ok:true}}})
  const result=await distill({...w.job,savePreparation:p=>{preparations.push(p);return true}})
  assert.equal(result.ok,false);assert.equal(result.blocked,true);assert.equal(result.reason,'memory-local-stop-unconfirmed');assert.equal(reviews,0)
  assert.equal(preparations.at(-1).status,'unresolved')
 }
})
test('only a finished local response is cached and replayed; old ready records without its proof do not become trusted',async t=>{
 const w=fixture(t);let calls=0,reviews=0,now=100
 const process=createExperienceDistiller({chatOnce:async()=>{calls++;return{content:w.raw,localTask:{stopConfirmed:true,finishReason:'stop'}}},enqueueReview:()=>{reviews++;return{ok:false,error:'injected-review-save-failed'}}})
 const queue=createExperienceQueue({process,now:()=>now,retryDelayMs:1});const first=await queue.enqueue(w.job);assert.equal(first.ok,false)
 const file=path.join(w.workspace,'self','experience-distill-queue.jsonl'),stored=JSON.parse(fs.readFileSync(file,'utf8'))
 assert.equal(stored.preparation.status,'ready');assert.deepEqual(stored.preparation.terminal,{stopConfirmed:true,finishReason:'stop',discarded:false})
 now=102;await queue.recover(w);for(let i=0;i<20&&queue.status().running;i++)await new Promise(r=>setImmediate(r));assert.equal(calls,1);assert.equal(reviews,2)
 delete stored.preparation.terminal;const again=await process({...w.job,preparation:stored.preparation});assert.equal(again.blocked,true);assert.equal(again.reason,'memory-preparation-stop-unconfirmed');assert.equal(calls,1);assert.equal(reviews,2)
})
