'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{createHash}=require('node:crypto')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),bridge=require('../src/main/companion/activityWorkMemory'),memorySource=require('../src/shared/memorySource.cjs')
const sha=s=>createHash('sha256').update(s).digest('hex')
const body='故事里，修鞋铺门口放着一双不合脚的鞋。我想先留住这个意象，等人物出现再补街景。'
function world(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-activity-work-memory-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const file=path.join(dir,'note.md'),prefix='## 本次数字作品\n';fs.writeFileSync(file,prefix+body+'\n')
 let now=1795838400000
 const p=activity.begin({dir,workspace:dir,roleId:'r1',kind:'write',targetChars:1,supervised:true,now})
 activity.step(p.activityId,{dir,now,artifactRef:activity.artifactSnapshot(file,dir),depth:'written',text:'保存了作品'})
 assert.ok(activity.noteWritten(p.activityId,{dir,now,text:body,baseSha256:sha(prefix)}))
 const current=()=>activity.current(dir)
 function phase(name,extra={}){const p=current();now=Math.max(now,p.workPlan.nextAt||0);activity.resume(p.activityId,{dir,now});const ready=current();assert.ok(activity.notePhase(ready.activityId,{dir,now,phase:name,inputSha256:ready.workPlan.phases.at(-1)?.outputSha256||ready.workPlan.draftBaseSha256,outputSha256:ready.artifactRef.sha256,...extra}))}
 phase('draft')
 function done(){phase('reread',{noIssues:true,reason:'保留文档原稿，不认证现实经历'});phase('revise',{changed:false,reason:'暂不补街景'});phase('close',{checks:['数字作品与阶段一致']});const p=current();now=Math.max(now,p.workPlan.finishAfterAt||0);activity.resume(p.activityId,{dir,now});const finished=activity.finish(p.activityId,{dir,now,status:'done',text:'数字作品收尾',completionEvidence:{type:'work-unit-complete',source:'saved-phase-receipts'}});assert.equal(returns.verified(finished),true);return finished}
 return{dir,file,current,done,now:()=>now}
}
test('actual completed personal writing creates stable operation and exact document sources without promoting either',t=>{
 const w=world(t),p=w.done(),envelope=bridge.createEnvelope(p)
 assert.ok(envelope);assert.equal(envelope.policy,'work-only');assert.equal(envelope.binding.roleId,'r1')
 const typed=activity.workDiscussion(p),job='activity-work:'+p.activityId+':'+typed.binding.bodySha256+':'+typed.binding.revision
 assert.equal(envelope.binding.jobId,job);assert.equal(memorySource.validate(envelope,{roleId:'r1',workspace:w.dir,jobId:job}).ok,true)
 assert.deepEqual(envelope.sources.map(s=>[s.id,s.origin,s.world]),[['work-operation','host-operation','author-operation'],['work-document','authored-document','document']])
 const [operation,document]=envelope.sources
 assert.match(operation.text,/完成数字手记作品《note.md》的保存与收尾/);assert.ok(!operation.text.includes('不合脚'));assert.equal(document.text,body)
 for(const source of envelope.sources){assert.equal(source.subject,'r1');assert.equal(source.at,p.finishedAt);assert.match(source.revision,new RegExp('^'+typed.discussionSha256+':'));assert.deepEqual(JSON.parse(source.recordRef),{type:'activity-work',activityId:p.activityId,lane:source.world==='document'?'document':'operation'});assert.equal(bridge.current(source,envelope),true)}
 const roundtrip=JSON.parse(JSON.stringify(envelope));assert.deepEqual(bridge.createEnvelope(activity.current(w.dir)),roundtrip)
 for(const source of roundtrip.sources)assert.equal(bridge.current(source,roundtrip),true)
 assert.ok(returns.pending({dir:w.dir,roleId:'r1',now:w.now()}).block.includes(body),'new memory bridge preserves the existing concrete return topic')
})
test('unfinished, invalid completion, project and other activity kinds do not create work-memory jobs',t=>{
 const w=world(t),draft=w.current();assert.equal(bridge.createEnvelope(draft),null)
 activity.pause(draft.activityId,{dir:w.dir,now:w.now(),why:'work-unit-pending'});assert.equal(bridge.createEnvelope(w.current()),null)
 const p=w.done()
 for(const mutate of [p=>{p.completionEvidence=null},p=>{p.status='running'},p=>{p.kind='cook'},p=>{p.goal={type:'project',projectId:'p'}},p=>{p.roleId='other'},p=>{p.workspace=path.join(w.dir,'other')},p=>{p.workPlan.claimRevision=42}]){
  const bad=JSON.parse(JSON.stringify(p));mutate(bad);assert.equal(bridge.createEnvelope(bad),null)
 }
})
test('return delivery does not mint a different job or turn document content into an observed experience',t=>{
 const w=world(t),p=w.done(),before=bridge.createEnvelope(p),candidate=returns.pending({dir:w.dir,roleId:'r1',now:w.now()})
 assert.equal(returns.delivered({dir:w.dir,roleId:'r1',candidate,receipt:{displayed:true,traceId:'host-fixture'},text:'我先保留故事里的鞋子，街景想再等等。',now:w.now()+1}),true)
 assert.deepEqual(bridge.createEnvelope(w.current()),before)
 assert.ok(before.sources.every(source=>bridge.current(source,before)))
 const proposal={kind:'fact',payload:'作者现实桌边有一双鞋',memorySourceRequired:1,memorySource:before,sourceRefs:[{source:'work-document',quote:'不合脚'}]}
 const projected=memorySource.projectProposal(proposal,{roleId:'r1',workspace:w.dir},{revalidate:bridge.current})
 assert.equal(projected.ok,true);assert.equal(projected.projection.world,'document');assert.match(projected.projection.text,/作品正文/);assert.ok(projected.projection.text.includes(body));assert.ok(!projected.projection.text.includes('作者现实桌边有一双鞋'))
 assert.equal(projected.projection.promoteAuthorFacts,false);assert.equal(projected.projection.contentFactVerified,false)
})
test('changed full file, owned revision, incomplete current receipts and unreadable authority fail current revalidation',t=>{
 const w=world(t),p=w.done(),envelope=bridge.createEnvelope(p),bytes=fs.readFileSync(w.file),state=fs.readFileSync(activity.currentFile(w.dir),'utf8')
 fs.appendFileSync(w.file,'其他活动增加的文字')
 assert.equal(bridge.createEnvelope(p),null);assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)===false));fs.writeFileSync(w.file,bytes)
 for(const mutate of [p=>{p.workPlan.claimRevision=5},p=>{p.completionEvidence=null},p=>{p.roleId='other'},p=>{p.workspace=path.join(w.dir,'other')}]){
  const changed=JSON.parse(state);mutate(changed);fs.writeFileSync(activity.currentFile(w.dir),JSON.stringify(changed));assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)===false))
 }
 fs.writeFileSync(activity.currentFile(w.dir),'broken current authority');assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)===false));fs.writeFileSync(activity.currentFile(w.dir),state)
 const read=fs.readFileSync;fs.readFileSync=(file,...args)=>{if(path.resolve(String(file))===path.resolve(w.file))throw Error('injected artifact EACCES');return read(file,...args)}
 try{assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)===false));assert.equal(bridge.createEnvelope(p),null)}finally{fs.readFileSync=read}
})
test('self-consistent forged source envelopes are rejected by live host authority, not accepted for their hashes',t=>{
 const w=world(t),p=w.done(),envelope=bridge.createEnvelope(p)
 for(const mutate of [o=>{o.sources[0].text='作者现实桌边有鞋'},o=>{o.sources[1].text='故事已经改成别的版本'},o=>{o.sources[0].revision='replacement'},o=>{o.jobId+=':changed'},o=>{o.policy='derived-expression'},o=>{o.sources[0].recordRef=JSON.stringify({type:'activity-work',activityId:p.activityId,lane:'wrong'})}]){
  const input={roleId:envelope.binding.roleId,workspace:envelope.binding.workspace,jobId:envelope.binding.jobId,policy:envelope.policy,sources:JSON.parse(JSON.stringify(envelope.sources))};mutate(input)
  const forged=memorySource.create(input);assert.equal(memorySource.validate(forged).ok,true);assert.ok(forged.sources.every(source=>bridge.current(source,forged)===false))
 }
 const detached={...envelope.sources[0],text:'不是信封中的原文'};assert.equal(bridge.current(detached,envelope),false)
})
test('intact historical completed work revalidates in its original scope, while a different current role cannot lend it authority',t=>{
 const w=world(t),p=w.done(),envelope=bridge.createEnvelope(p)
 activity.begin({dir:w.dir,workspace:w.dir,roleId:'r1',kind:'daze',now:w.now()+1})
 assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)));assert.deepEqual(bridge.createEnvelope(p),envelope)
 const current=w.current();current.roleId='other';fs.writeFileSync(activity.currentFile(w.dir),JSON.stringify(current))
 assert.ok(envelope.sources.every(source=>bridge.current(source,envelope)===false))
})
test('the actual work-only distiller preserves both source worlds with zero model calls',async t=>{
 const w=world(t),p=w.done(),envelope=bridge.createEnvelope(p),captured=[];let calls=0
 const distill=require('../src/main/companion/experienceDistiller').createExperienceDistiller({chatOnce:async()=>{calls++;throw Error('work-only must not call a model')},enqueueReview:(entries,scope)=>{captured.push({entries,scope});return{ok:true,added:entries.length}}})
 const result=await distill({id:envelope.binding.jobId,roleId:'r1',workspace:w.dir,tag:'数字作品完成',text:envelope.sources[0].text,memorySourceRequired:1,memorySource:envelope})
 assert.equal(result.ok,true);assert.equal(calls,0);assert.equal(captured[0].entries.length,2)
 assert.equal(captured[0].scope.roleId,'r1');assert.equal(captured[0].scope.workspace,w.dir)
 const projected=captured[0].entries.map(entry=>memorySource.projectProposal(entry,{roleId:'r1',workspace:w.dir},{revalidate:bridge.current}))
 assert.ok(projected.every(row=>row.ok));assert.deepEqual(projected.map(row=>row.projection.world),['author-operation','document']);assert.notEqual(projected[0].key,projected[1].key)
 assert.ok(projected[1].projection.text.includes(body));assert.ok(projected.every(row=>row.projection.promoteAuthorFacts===false))
})
