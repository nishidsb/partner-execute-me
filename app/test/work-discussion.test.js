'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),expression=require('../src/main/companion/expression'),discussion=require('../src/main/companion/workDiscussion')
const sha=value=>crypto.createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
const body='故事里，修鞋铺门口还留着那双不合脚的鞋。我想先留住这个意象，等人物出现后再补街景。'
function world(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-work-discussion-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 let now=1795838400000
 const file=path.join(dir,'note.md'),prefix='## 旧活动\n这份旧文字不属于本次活动。\n## 本次作品\n'
 fs.writeFileSync(file,prefix+body+'\n')
 const first=activity.begin({dir,workspace:dir,roleId:'r1',kind:'write',targetChars:1,supervised:true,now})
 activity.step(first.activityId,{dir,now,text:'旧进度误把作品鞋子放到现实桌上',artifactRef:activity.artifactSnapshot(file,dir),depth:'written'})
 assert.ok(activity.noteWritten(first.activityId,{dir,text:body,baseSha256:sha(prefix),now}))
 const current=()=>activity.current(dir)
 function phase(name,extra={}){const old=current();now=Math.max(now,old.workPlan.nextAt||0);activity.resume(old.activityId,{dir,now});const p=current();return activity.notePhase(p.activityId,{dir,now,phase:name,inputSha256:p.workPlan.phases.at(-1)?.outputSha256||p.workPlan.draftBaseSha256,outputSha256:p.artifactRef.sha256,...extra})}
 assert.ok(phase('draft'))
 function done(){assert.ok(phase('reread',{noIssues:true,reason:'旧编辑判断，未证明作者经历'}));assert.ok(phase('revise',{changed:false,reason:'保留鞋子的意象，暂时不补街景'}));assert.ok(phase('close',{checks:['保存范围和阶段一致']}));const p=current();now=Math.max(now,p.workPlan.finishAfterAt||0);activity.resume(p.activityId,{dir,now});return activity.finish(p.activityId,{dir,now,status:'done',text:'作品收尾',completionEvidence:{type:'work-unit-complete',source:'saved-phase-receipts'}})}
 return{dir,file,current,done,now:()=>now}
}
test('saved draft and paused work retain specific document content in the actual activity prompt',t=>{
 const w=world(t),p=w.current(),facts=activity.workProjection(p),d=activity.workDiscussion(p)
 assert.ok(d);assert.equal(d.excerpt.text,body);assert.equal(d.excerpt.world,'document');assert.equal(d.excerpt.reviewStatus,'draft')
 assert.equal(d.binding.artifactSha256,p.artifactRef.sha256);assert.equal(d.binding.bodySha256,sha(body));assert.notEqual(d.binding.bodySha256,p.artifactRef.sha256)
 assert.equal(d.binding.activityId,p.activityId);assert.equal(d.binding.roleId,'r1');assert.equal(d.binding.revision,0)
 assert.equal(d.contentFactVerified,false);assert.equal(d.promoteAuthorFacts,false);assert.equal(d.jointExperienceVerified,false)
 assert.equal(facts.documentExcerpt,null);assert.ok(!JSON.stringify(facts).includes('不合脚'))
 const prompt=activity.blockOf(p,{now:w.now()});assert.ok(prompt.includes(body));assert.match(prompt,/document世界，不是作者现实经历/);assert.ok(!prompt.includes('旧文字不属于'))
 activity.pause(p.activityId,{dir:w.dir,now:w.now(),why:'source-review-unresolved',text:'正文误判不能改成现实经历'})
 const reloaded=JSON.parse(fs.readFileSync(activity.currentFile(w.dir),'utf8'))
 assert.ok(activity.blockOf(reloaded,{now:w.now()}).includes(body));assert.equal(discussion.validate(activity.workDiscussion(reloaded),{roleId:'r1',workspace:w.dir,activityId:p.activityId}).ok,true)
 assert.equal(activity.blockOf(reloaded,{now:w.now()+activity.STALE_MS+1}),'')
})
test('legacy completed work returns a concrete topic through return and both expression prompt consumers',t=>{
 const w=world(t),p=w.done();assert.equal(returns.verified(p),true)
 const candidate=returns.raise(p,{now:w.now()});assert.equal(candidate.data.workDiscussionVersion,1);assert.equal(candidate.data.workDiscussion.excerpt.world,'document')
 assert.equal(candidate.data.workDiscussion.excerpt.reviewStatus,'draft');assert.ok(!JSON.stringify(candidate.evidence).includes('不合脚'))
 const stored=expression.list({dir:w.dir})[0]
 for(const prompt of [returns.pending({dir:w.dir,roleId:'r1',now:w.now()}).block,expression.evidenceOf(stored,{dir:w.dir,now:w.now()}),expression.pendingBlock({dir:w.dir,now:w.now()})]){
  assert.ok(prompt.includes(body));assert.match(prompt,/document世界/);assert.ok(!prompt.includes('旧进度误把'))
 }
 assert.equal(candidate.data.workDiscussion.decisions[0].change,'retained');assert.match(discussion.render(candidate.data.workDiscussion),/保留鞋子的意象/)
 const before=expression.list({dir:w.dir})[0]
 assert.equal(returns.delivered({dir:w.dir,candidate,roleId:'r1',receipt:{displayed:true,traceId:'d16'},text:'故事里的鞋子我先留着，街景还想再等等。',now:w.now()+1}),true)
 assert.equal(returns.pending({dir:w.dir,roleId:'r1',now:w.now()+2}),null)
 const after=expression.list({dir:w.dir})[0];assert.equal(after.status,'said');assert.equal(after.expiresAt,before.expiresAt)
})
test('legacy candidate refresh preserves the exact claim and TTL while attaching current document evidence',t=>{
 const w=world(t),p=w.done(),id='act:'+p.activityId
 expression.raise({dir:w.dir,workspace:w.dir,roleId:'r1',id,kind:'activity-done',now:w.now(),sourceAt:p.finishedAt,evidence:[{label:'错误旧亲历',value:'我的桌边有鞋子'}],data:{activityId:p.activityId}})
 const oldCandidate=expression.list({dir:w.dir})[0],oldPrompt=expression.evidenceOf(oldCandidate,{dir:w.dir,now:w.now()})
 assert.ok(!oldPrompt.split('【作品话题材料')[0].includes('我的桌边有鞋子'),'the actual activity resolves legacy omitted kind before any return refresh')
 assert.ok(oldPrompt.includes(body));assert.match(oldPrompt,/document世界/)
 expression.claim({dir:w.dir,workspace:w.dir,roleId:'r1',id,by:'desktop',generation:'g1',now:w.now()})
 const before=expression.list({dir:w.dir})[0],fresh=returns.raise(p,{now:w.now()+1}),after=expression.list({dir:w.dir})[0]
 assert.equal(fresh.status,'claimed');assert.equal(after.status,'claimed');assert.equal(after.expiresAt,before.expiresAt);assert.equal(after.claimedAt,before.claimedAt);assert.equal(after.claimedGen,before.claimedGen);assert.equal(after.updatedAt,before.updatedAt)
 assert.equal(after.data.workDiscussion.excerpt.text,body);assert.ok(!JSON.stringify(after.evidence).includes('我的桌边'))
 assert.equal(returns.pending({dir:w.dir,roleId:'r1',now:w.now()+2}),null,'refresh must not reopen a claim')
})
test('scope, cached revision and new-contract version tampering never fall back to an unbound topic',t=>{
 const w=world(t),p=w.done(),candidate=returns.raise(p,{now:w.now()})
 assert.equal(activity.workDiscussion(p,{roleId:'other'}),null);assert.equal(activity.workDiscussion(p,{workspace:path.join(w.dir,'other')}),null)
 assert.equal(discussion.validate(candidate.data.workDiscussion,{roleId:'other'}).ok,false)
 assert.ok(!expression.evidenceOf({...candidate,roleId:'other'},{dir:w.dir,now:w.now()}).includes('不合脚'))
 assert.ok(!expression.evidenceOf(candidate,{dir:path.join(w.dir,'other'),now:w.now()}).includes('不合脚'))
 const altered=JSON.parse(JSON.stringify(candidate)),{discussionSha256,...payload}=altered.data.workDiscussion
 payload.binding.revision++;altered.data.workDiscussion={...payload,discussionSha256:sha(payload)}
 assert.ok(!expression.evidenceOf(altered,{dir:w.dir,now:w.now()}).includes('不合脚'),'resealed stale revision must match actual host activity')
 for(const mutate of [c=>{c.data.workDiscussionVersion=2},c=>{delete c.data.workDiscussion},c=>{c.data.workDiscussion.excerpt.world='author'}]){
  const copy=JSON.parse(JSON.stringify(candidate));mutate(copy);assert.ok(!expression.evidenceOf(copy,{dir:w.dir,now:w.now()}).includes('不合脚'))
 }
})
test('full-artifact drift, missing chunks, read failure and unknown activity review versions degrade to digital facts',t=>{
 const w=world(t),p=w.done(),candidate=returns.raise(p,{now:w.now()}),bytes=fs.readFileSync(w.file)
 fs.appendFileSync(w.file,'外部添加，不属于本次活动')
 assert.equal(activity.workDiscussion(p),null);assert.equal(discussion.validate(candidate.data.workDiscussion).ok,false)
 assert.ok(!expression.evidenceOf(candidate,{dir:w.dir,now:w.now()}).includes('不合脚'));fs.writeFileSync(w.file,bytes)
 const bad=JSON.parse(JSON.stringify(p));bad.workPlan.chunks=[];assert.equal(activity.workDiscussion(bad),null)
 const unknown=JSON.parse(JSON.stringify(p));unknown.workPlan.sourceReviewVersion=2;assert.equal(activity.workDiscussion(unknown),null)
 const read=fs.readFileSync;fs.readFileSync=(file,...args)=>{if(path.resolve(String(file))===path.resolve(w.file))throw Error('injected EACCES');return read(file,...args)}
 try{assert.equal(activity.workDiscussion(p),null);assert.ok(!expression.evidenceOf(candidate,{dir:w.dir,now:w.now()}).includes('不合脚'))}finally{fs.readFileSync=read}
})
test('historical activity with an intact artifact remains a document topic without reviving a completed candidate',t=>{
 const w=world(t),p=w.done(),candidate=returns.raise(p,{now:w.now()})
 activity.begin({dir:w.dir,workspace:w.dir,roleId:'r1',kind:'daze',now:w.now()+1})
 assert.ok(expression.evidenceOf(candidate,{dir:w.dir,now:w.now()+2}).includes(body),'actual ledger owns this older work scope')
 expression.settle({dir:w.dir,id:candidate.id,status:'said',text:'已谈过作品',now:w.now()+3})
 assert.equal(expression.pendingBlock({dir:w.dir,now:w.now()+4}),'')
 assert.ok(!expression.evidenceOf(candidate,{dir:w.dir,now:candidate.expiresAt+1}).includes('不合脚'))
 fs.writeFileSync(activity.currentFile(w.dir),'broken JSON')
 assert.ok(!expression.evidenceOf(candidate,{dir:w.dir,now:w.now()+4}).includes('不合脚'),'unreadable authority cannot resurrect historical material')
})
test('typed work content never invents a shared experience from narrative assertions',t=>{
 const w=world(t),p=w.current()
 p.workPlan.grounding={evidence:'【合成材料】双方说好把鞋留在门口。',sha256:sha('【合成材料】双方说好把鞋留在门口。')}
 const d=activity.workDiscussion(p)
 assert.deepEqual(d.sharedAnchors,[]);assert.equal(d.jointExperienceVerified,false)
 assert.match(discussion.render(d),/没有证明双方共同做过/)
 const tampered=JSON.parse(JSON.stringify(d));tampered.sharedAnchors=[{text:'双方说好'}]
 assert.equal(discussion.validate(tampered).ok,false)
})
test('malformed optional activity records and resealed malformed discussions fail closed without throwing',t=>{
 const w=world(t),p=w.current()
 for(const mutate of [p=>{p.workPlan.chunks={}},p=>{p.workPlan.chunks=[null]},p=>{p.workPlan.phases={}},p=>{p.workspace={}},p=>{p.roleId={}}]){
  const copy=JSON.parse(JSON.stringify(p));mutate(copy)
  assert.doesNotThrow(()=>activity.blockOf(copy,{now:w.now()}))
 }
 const original=activity.workDiscussion(p)
 for(const mutate of [p=>{p.decisions={}},p=>{p.excerpt.text=null},p=>{p.binding.workspace='relative'},p=>{p.decisions=[{world:'author',text:'身体经历',sourceRef:'wrong',change:'revised'}]}]){
  const {discussionSha256,...payload}=JSON.parse(JSON.stringify(original));mutate(payload);const malformed={...payload,discussionSha256:sha(payload)}
  assert.equal(discussion.validate(malformed).ok,false);assert.equal(discussion.render(malformed),'')
 }
})
