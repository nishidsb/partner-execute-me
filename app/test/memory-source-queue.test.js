'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const source=require('../src/shared/memorySource.cjs'),review=require('../src/main/companion/review')
const {createExperienceQueue}=require('../src/main/companion/experienceQueue'),{createReviewEnqueuer}=require('../src/main/companion/reviewEnqueuer')
const {createExperienceDistiller}=require('../src/main/companion/experienceDistiller')
function world(t){const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-source-queue-'));t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));const roleId='source-queue-role',jobId='source-job-one';const memorySource=source.create({roleId,workspace,jobId,policy:'work-only',sources:[{origin:'host-operation',world:'author-operation',subject:roleId,at:1,recordRef:'test:saved-artifact',text:'已保存数字作品《鞋子的故事.md》，文件SHA为测试绑定。'}]});return{workspace,roleId,jobId,memorySource}}
const item=w=>({kind:'memory',proposedKind:'fact',what:'桌上有鞋',payload:'桌上有鞋',memorySourceRequired:1,memorySource:w.memorySource,sourceRefs:[{source:'s1',quote:'已保存数字作品'}],sourceJobId:w.jobId})
test('work-only queue/review preserves sources across disk reload, bypasses model and stores canonical work content',async t=>{
 const w=world(t),target=path.join(w.workspace,'actual-memory.json');let calls=0,apply=0
 const enqueueReview=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:(entry,scope)=>{
  const durable=review.load(scope.workspace).find(x=>x.id===entry.id);assert.equal(durable.status,'approved');assert.equal(durable.applyAttempt.status,'started')
  const p=source.projectProposal(entry,scope);assert.equal(p.ok,true);fs.writeFileSync(target,JSON.stringify(p.projection));apply++;return{ok:true,committed:true,before:[],projectionKind:'source-memory'}
 }})
 const distill=createExperienceDistiller({chatOnce:async()=>{calls++;throw Error('model forbidden')},enqueueReview})
 const queue=createExperienceQueue({process:distill});const r=await queue.enqueue({id:w.jobId,text:'已保存数字作品',roleId:w.roleId,workspace:w.workspace,memorySource:w.memorySource})
 assert.equal(r.ok,true);assert.equal(r.committed,1);assert.equal(calls,0);assert.equal(apply,1)
 const stored=JSON.parse(fs.readFileSync(target,'utf8'));assert.equal(stored.world,'author-operation');assert.ok(stored.text.includes('数字作品'));assert.ok(!stored.text.includes('桌上有鞋'))
 const disk=review.load(w.workspace)[0];assert.deepEqual(disk.memorySource,JSON.parse(JSON.stringify(w.memorySource)));assert.equal(disk.sourceRefs[0].source,'s1');assert.equal(disk.status,'applied')
 const dupe=enqueueReview([item(w)],w);assert.equal(dupe.dup,1);assert.equal(apply,1);assert.equal(review.load(w.workspace)[0].votes,1)
})
test('malformed source cannot enter queue and corruption cannot erase a durable queue',async t=>{
 const w=world(t);let calls=0;const q=createExperienceQueue({process:async()=>{calls++;return{ok:true}}})
 const bad=JSON.parse(JSON.stringify(w.memorySource));bad.sources[0].text='已变更'
 assert.equal((await q.enqueue({id:w.jobId,text:'x',...w,memorySource:bad})).ok,false);assert.equal(calls,0)
 const file=path.join(w.workspace,'self/experience-distill-queue.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'{corrupt\n')
 assert.equal((await q.enqueue({id:w.jobId,text:'x',...w})).reason,'persist-failed');assert.equal(fs.readFileSync(file,'utf8'),'{corrupt\n');assert.equal(calls,0)
})
test('recovered binding loss is durable blocked without another provider request',async t=>{
 const w=world(t);let now=100,calls=0
 const q=createExperienceQueue({now:()=>now,retryDelayMs:1,process:async()=>({ok:false,reason:'fixture-provider-busy'})})
 await q.enqueue({id:w.jobId,text:'x',roleId:w.roleId,workspace:w.workspace,memorySource:w.memorySource})
 const file=path.join(w.workspace,'self/experience-distill-queue.jsonl'),row=JSON.parse(fs.readFileSync(file,'utf8'));delete row.memorySource;fs.writeFileSync(file,JSON.stringify(row)+'\n')
 now=102;const recover=createExperienceQueue({now:()=>now,process:async()=>{calls++;return{ok:true}}});assert.equal(await recover.recover(w),1)
 for(let i=0;i<10&&recover.status().running;i++)await new Promise(r=>setImmediate(r))
 assert.equal(calls,0);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).blocked,true);assert.equal(await recover.recover(w),0)
})
test('candidate persistence and source permission precede any target mutation',t=>{
 const w=world(t);let apply=0
 const fail={...review,save:()=>{throw Error('disk fail')}}
 const q=createReviewEnqueuer({review:fail,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:()=>{apply++;return{ok:true,committed:true,before:[]}}})
 assert.equal(q([item(w)],w).error,'save-failed');assert.equal(apply,0)
 const q2=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:()=>{apply++;return{ok:true,committed:true,before:[]}}})
 const noRefs={...item(w),sourceRefs:[]};const r=q2([noRefs],w);assert.equal(r.blocked,1);assert.equal(apply,0);assert.equal(review.load(w.workspace)[0].status,'pending')
})
test('explicit refused or unconfirmed sink cannot be marked applied; bad review ledger is preserved',t=>{
 const w=world(t);const q=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:()=>({ok:false,committed:false,reason:'source-stale'})})
 assert.equal(q([item(w)],w).committed,0);const row=review.load(w.workspace)[0];assert.equal(row.status,'approved');assert.equal(row.applyAttempt.status,'not-committed')
 fs.writeFileSync(review.fileFor(w.workspace),'{broken\n');assert.equal(q([item(w)],w).error,'review-read-failed');assert.equal(fs.readFileSync(review.fileFor(w.workspace),'utf8'),'{broken\n')
})
test('model schema is local-adapter input; old tags become source-bound unverified candidate once',async t=>{
 const w=world(t);const envelope=source.create({...w,policy:'utterance-only',sources:[{origin:'character-utterance',world:'utterance',subject:w.roleId,at:1,recordRef:'test:said',text:'故事里，我把鞋放在桌上。'}]})
 let request,received,calls=0
 const distill=createExperienceDistiller({chatOnce:async args=>{request=args;calls++;return{content:'[他] 用户买了鞋｜5',localTask:{stopConfirmed:true,finishReason:'stop'}}},enqueueReview:(entries,scope)=>{received={entries,scope};return{ok:true,added:entries.length,committed:0}}})
 const r=await distill({id:w.jobId,roleId:w.roleId,workspace:w.workspace,text:'speech',memorySourceRequired:1,memorySource:envelope})
 assert.equal(r.ok,true);assert.equal(calls,1);assert.equal(request.jsonMode,true);assert.ok(request.jsonSchema);assert.equal(request.baseUrl,undefined);assert.equal(request.apiKey,undefined)
 assert.equal(received.entries[0].sourceStatus,'unverified-model-output');assert.equal(source.projectProposal(received.entries[0]).ok,false);assert.equal(received.scope.roleId,w.roleId)
})
test('review target commit then receipt-save failure recovers approved source idempotently',t=>{
 const w=world(t),target=path.join(w.workspace,'source-target.json');let saves=0,targetWrites=0
 const failingReview={...review,save:(ws,rows)=>{saves++;if(saves===3)throw Error('after target commit');return review.save(ws,rows)}}
 const q=createReviewEnqueuer({review:failingReview,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:entry=>{
  const projected=source.projectProposal(entry,w);const old=fs.existsSync(target)?JSON.parse(fs.readFileSync(target,'utf8')):null
  if(!old){fs.writeFileSync(target,JSON.stringify({key:projected.key,text:projected.projection.text}));targetWrites++}else assert.equal(old.key,projected.key)
  return{ok:true,committed:true,before:[],projectionKind:'source-memory'}
 }})
 const first=q([item(w)],w);assert.equal(first.error,'apply-receipt-save-failed');assert.equal(first.committed,1)
 assert.equal(review.load(w.workspace)[0].status,'approved');assert.equal(review.load(w.workspace)[0].applyAttempt.status,'started')
 const retry=q([item(w)],w);assert.equal(retry.ok,true);assert.equal(retry.dup,1);assert.equal(retry.committed,1);assert.equal(targetWrites,1)
 assert.equal(review.load(w.workspace)[0].status,'applied');assert.equal(review.load(w.workspace)[0].votes,1)
})
test('ready model preparation survives review failure and process recovery without a second model call',async t=>{
 const w=world(t),envelope=source.create({...w,policy:'reported-content',sources:w.memorySource.sources});let modelCalls=0,enqueues=0,now=100
 const process=createExperienceDistiller({chatOnce:async()=>{modelCalls++;return{content:JSON.stringify({proposals:[{kind:'memory',text:'作品被保存',sourceRefs:[{source:'s1',quote:'已保存数字作品'}]}]}),localTask:{stopConfirmed:true,finishReason:'stop'}}},
  enqueueReview:()=>++enqueues===1?{ok:false,error:'review-save-failed'}:{ok:true,added:1}})
 const q=createExperienceQueue({process,now:()=>now,retryDelayMs:1});const first=await q.enqueue({id:w.jobId,text:'saved',roleId:w.roleId,workspace:w.workspace,memorySource:envelope})
 assert.equal(first.ok,false);const file=path.join(w.workspace,'self/experience-distill-queue.jsonl'),disk=JSON.parse(fs.readFileSync(file,'utf8'))
 assert.equal(disk.preparation.status,'ready');assert.ok(disk.preparation.rawSha256);assert.equal(modelCalls,1)
 now=102;const recovered=createExperienceQueue({process,now:()=>now});assert.equal(await recovered.recover(w),1)
 for(let i=0;i<20&&recovered.status().running;i++)await new Promise(r=>setImmediate(r))
 assert.equal(modelCalls,1);assert.equal(enqueues,2);assert.equal(fs.readFileSync(file,'utf8'),'')
})
test('a reserved interrupted preparation is retained and never silently regenerated',async t=>{
 const w=world(t),envelope=source.create({...w,policy:'reported-content',sources:w.memorySource.sources});let calls=0,now=10
 const process=createExperienceDistiller({chatOnce:async()=>{calls++;throw Error('simulated interruption')},enqueueReview:()=>{throw Error('no output')}})
 const q=createExperienceQueue({process,now:()=>now,retryDelayMs:1});await q.enqueue({id:w.jobId,text:'saved',roleId:w.roleId,workspace:w.workspace,memorySource:envelope})
 const file=path.join(w.workspace,'self/experience-distill-queue.jsonl');assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).preparation.status,'started')
 now=12;const recovered=createExperienceQueue({process,now:()=>now});assert.equal(await recovered.recover(w),1)
 for(let i=0;i<20&&recovered.status().running;i++)await new Promise(r=>setImmediate(r))
 assert.equal(calls,1);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).blocked,true)
})
test('review refuses foreign role/workspace source before copying it into another ledger',t=>{
 const w=world(t),other={workspace:path.join(w.workspace,'other-role'),roleId:'other-role'};let apply=0
 const enqueue=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:()=>{apply++;return{ok:true,committed:true,before:[]}}})
 assert.equal(enqueue([item(w)],other).error,'memory-source-scope');assert.equal(apply,0);assert.equal(fs.existsSync(review.fileFor(other.workspace)),false)
 assert.equal(enqueue([{...item(w),sourceJobId:'wrong-job'}],w).error,'memory-source-scope');assert.equal(apply,0)
})
test('a modified ready reply is blocked on recovery and cannot trigger replacement generation',async t=>{
 const w=world(t),envelope=source.create({...w,policy:'reported-content',sources:w.memorySource.sources});let modelCalls=0,now=100
 const process=createExperienceDistiller({chatOnce:async()=>{modelCalls++;return{content:'{"proposals":[]}',localTask:{stopConfirmed:true,finishReason:'stop'}}},enqueueReview:()=>({ok:false})})
 // Keep a failed handoff after an actual nonempty selection.
 const actual=createExperienceDistiller({chatOnce:async()=>{modelCalls++;return{content:JSON.stringify({proposals:[{kind:'memory',text:'保存作品',sourceRefs:[{source:'s1',quote:'已保存数字作品'}]}]}),localTask:{stopConfirmed:true,finishReason:'stop'}}},enqueueReview:()=>({ok:false})})
 const first=createExperienceQueue({process:actual,now:()=>now,retryDelayMs:1});await first.enqueue({id:w.jobId,text:'saved',roleId:w.roleId,workspace:w.workspace,memorySource:envelope})
 const file=path.join(w.workspace,'self/experience-distill-queue.jsonl'),row=JSON.parse(fs.readFileSync(file,'utf8'));row.preparation.raw='替换的回复';fs.writeFileSync(file,JSON.stringify(row)+'\n')
 now=102;const recovered=createExperienceQueue({process,now:()=>now});await recovered.recover(w)
 for(let i=0;i<20&&recovered.status().running;i++)await new Promise(r=>setImmediate(r))
 assert.equal(modelCalls,1);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).blocked,true)
})
