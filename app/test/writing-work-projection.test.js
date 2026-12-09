'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),expression=require('../src/main/companion/expression'),provenance=require('../src/main/companion/writingProvenance'),workfile=require('../src/main/companion/workfile')
const shoe='现在只有小屏幕映着我的倒影，和桌上那对还没穿上的不合脚的鞋。'
const keyboard='我把键盘敲得轻了些。'
const hash=text=>crypto.createHash('sha256').update(text).digest('hex')
function world(t,{reviewed=false}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-writing-projection-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const file=path.join(dir,'note.md'),body=keyboard+shoe,old='## 旧作品\n不属于本次活动。\n',all=old+'## 本次作品\n'+body+'\n'
 fs.writeFileSync(file,all)
 let now=1795838400000
 const p=activity.begin({dir,workspace:dir,roleId:'fixture-role',kind:'write',targetChars:1,supervised:true,now})
 activity.step(p.activityId,{dir,now,text:'在手记里写了「'+body+'」',nextStep:'继续观察'+shoe,artifactRef:activity.artifactSnapshot(file,dir),depth:'written'})
 const bundle=provenance.createBundle({roleId:p.roleId,workspace:dir,capturedAt:now,actorEvidence:[{kind:'host-operation',subject:p.roleId,domain:'digital-operation',sourceAt:now,content:'正在电脑上写数字手记。',ref:p.activityId}],quotedMaterials:[]})
 assert.ok(activity.noteWritten(p.activityId,{dir,now,text:body,baseSha256:hash(old),groundingEvidence:provenance.serialize(bundle),...(reviewed?{sourceReviewVersion:1}:{})}))
 function current(){return activity.current(dir)}
 function resume(){const p=current();now=Math.max(now,p.workPlan.nextAt||0);activity.resume(p.activityId,{dir,now});return current()}
 function phase(name,extra={}){
  const p=resume(),prior=p.workPlan.phases.at(-1)
  return activity.notePhase(p.activityId,{dir,now,phase:name,inputSha256:prior?.outputSha256||p.workPlan.draftBaseSha256,outputSha256:p.artifactRef.sha256,...extra})
 }
 function review(mode='reflection',{revision=0,editorial}={}){
  const api=require('../src/main/companion/writingClaimReview'),p=current(),body=workfile.scopedBody(fs.readFileSync(file,'utf8'),p.workPlan.chunks)
  return receiptFor(p,body,p.workPlan.chunks,revision,mode,editorial)
 }
 function finish(){const p=resume();now=Math.max(now,p.workPlan.finishAfterAt||0);return activity.finish(p.activityId,{dir,now,status:'done',text:'数字作品活动已完成；'+shoe,completionEvidence:{type:'work-unit-complete',source:'saved-phase-receipts'}})}
 assert.ok(phase('draft'))
 return{dir,file,body,bundle,current,resume,phase,review,finish,now:()=>now}
}
function receiptFor(p,body,chunks,revision,mode='reflection',editorial){
 const api=require('../src/main/companion/writingClaimReview'),loaded=provenance.read(p.workPlan.grounding.evidence)
 const bundle=loaded.ok?loaded.bundle:provenance.legacyBundle(p.workPlan.grounding.evidence,{roleId:p.roleId,workspace:p.workspace,capturedAt:p.workPlan.grounding.at})
 const context=api.createContext({body,sourceBundle:bundle,roleId:p.roleId,workspace:p.workspace,activityId:p.activityId,revision})
 const results=api.windows(context).map(window=>api.validateReview({schema:api.SCHEMA,reviewId:window.reviewId,units:window.units.map(unit=>({id:unit.id,mode,reason:'合成夹具的分类不证明语义真实',...(mode==='author-fact'?{domain:'physical-observation',support:'unsupported',refs:[]}: {})})),editorial:editorial||{noIssues:true,quote:'',reason:'合成编辑判断'}},window))
 return api.aggregate(context,results)
}
function assertWorkOnly(p,now){
 const work=activity.workProjection(p),block=activity.blockOf(p,{now})
 assert.ok(work);assert.equal(work.factScope,'digital-work-only');assert.equal(work.documentExcerpt,null)
 assert.equal(work.contentFactVerified,false);assert.equal(work.promoteAuthorFacts,false)
 assert.equal(work.savedCjkChars,(keyboard+shoe).match(/[\u3400-\u9fff]/g).length)
 for(const output of [JSON.stringify(work),block.split('【作品话题材料')[0]]){
  assert.ok(!output.includes(shoe));assert.ok(!output.includes(keyboard));assert.ok(!output.includes('不合脚'));assert.ok(!output.includes('倒影'))
 }
 assert.match(block,/数字作品/);assert.match(block,/note\.md/);assert.match(block,/不作为作者现实经历证据/)
 const discussion=activity.workDiscussion(p)
 if(discussion){assert.equal(discussion.excerpt.world,'document');assert.match(block,/作品话题材料/);assert.ok(block.includes(shoe));assert.equal(discussion.contentFactVerified,false)}
 return work
}
test('unreviewed drafts and failed source rereads expose host digital work only before and after reload',t=>{
 const w=world(t,{reviewed:true}),draft=w.current()
 assert.equal(assertWorkOnly(draft,w.now()).sourceReviewStatus,'unreviewed')
 assert.equal(returns.verified(draft),false);assert.equal(returns.pending({dir:w.dir,roleId:draft.roleId,now:w.now()}),null)
 const review=w.review('author-fact');assert.equal(review.ok,false);assert.equal(review.formatValid,true)
 assert.ok(w.phase('reread',{sourceReviewVersion:1,claimRevision:0,claimReview:review.receipt,noIssues:false,finding:keyboard,reason:'身体动作没有作者证据'}))
 activity.pause(draft.activityId,{dir:w.dir,now:w.now(),why:'claim-review-unresolved',text:shoe})
 assert.equal(assertWorkOnly(w.current(),w.now()).sourceReviewStatus,'needs-revision')
 const reloaded=JSON.parse(fs.readFileSync(activity.currentFile(w.dir),'utf8'))
 assert.equal(assertWorkOnly(reloaded,w.now()).sourceReviewStatus,'needs-revision')
 assert.equal(returns.verified(reloaded),false)
})
test('legacy completed writing remains returnable as digital work without promoting its opening',t=>{
 const w=world(t)
 assert.ok(w.phase('reread',{noIssues:true,reason:'旧的编辑判断'}));assert.ok(w.phase('revise',{changed:false,reason:'保留旧稿'}));assert.ok(w.phase('close',{checks:['数字产物与阶段已核对']}))
 const done=w.finish();assert.equal(returns.verified(done),true)
 assert.equal(assertWorkOnly(done,w.now()).sourceReviewStatus,'unreviewed')
 const candidate=returns.raise(done,{now:w.now()});assert.ok(candidate)
 assert.ok(!JSON.stringify(candidate.evidence).includes('不合脚'))
 for(const output of [returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()}).block,expression.pendingBlock({dir:w.dir,now:w.now()})]){assert.ok(output.includes('不合脚'));assert.match(output,/document世界/)}
 assert.equal(candidate.data.workDiscussion.excerpt.world,'document')
 assert.equal(candidate.data.contentFactVerified,false);assert.equal(candidate.data.promoteAuthorFacts,false)
 const pending=returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()})
 assert.equal(returns.delivered({dir:w.dir,roleId:done.roleId,candidate:pending,receipt:{displayed:true},text:'数字手记写好了。',now:w.now()}),true)
 assert.equal(returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()}),null)
})
test('even an accepted but semantically wrong reflection receipt never promotes shoe or keyboard details',t=>{
 const w=world(t,{reviewed:true}),review=w.review()
 assert.equal(review.ok,true);assert.equal(review.contentFactVerified,false)
 assert.notEqual(review.receipt.binding.bodySha256,w.current().artifactRef.sha256,'scoped-unit SHA differs from full notebook SHA')
 assert.ok(w.phase('reread',{claimReview:review.receipt,claimRevision:0,noIssues:true,reason:'仅完成编辑及引用检查'}))
 assert.ok(w.phase('revise',{claimReview:review.receipt,claimRevision:0,changed:false,reason:'保留当前作品'}))
 assert.ok(w.phase('close',{claimReview:review.receipt,claimRevision:0,checks:['作品范围与审查回执一致']}))
 const done=w.finish();assert.equal(returns.verified(done),true)
 assert.equal(assertWorkOnly(done,w.now()).sourceReviewStatus,'editorially-reviewed')
 const reloaded=activity.current(w.dir),pending=returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()})
 assert.equal(assertWorkOnly(reloaded,w.now()).sourceReviewStatus,'editorially-reviewed')
 assert.ok(pending);assert.ok(!JSON.stringify(pending.evidence).includes('不合脚'));assert.ok(pending.block.includes('不合脚'));assert.equal(pending.data.workDiscussion.excerpt.world,'document');assert.equal(pending.data.promoteAuthorFacts,false)
})
test('an existing legacy expression candidate is sanitized at activity-return consumption without reopening it',t=>{
 const w=world(t)
 assert.ok(w.phase('reread',{noIssues:true,reason:'旧判断'}));assert.ok(w.phase('revise',{changed:false,reason:'保留'}));assert.ok(w.phase('close',{checks:['完整']}))
 const done=w.finish(),id='act:'+done.activityId
 expression.raise({dir:w.dir,id,roleId:done.roleId,workspace:w.dir,kind:'activity-done',sourceAt:done.finishedAt,now:w.now(),evidence:[{label:'旧完成',value:shoe}],data:{activityId:done.activityId}})
 const pending=returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()})
 assert.ok(pending);assert.equal(pending.id,id);assert.equal(pending.status,'pending');assert.ok(!JSON.stringify(pending.evidence).includes('不合脚'));assert.match(pending.block,/document世界/)
 expression.settle({dir:w.dir,id,status:'said',text:'已经分享作品',now:w.now()})
 assert.equal(returns.pending({dir:w.dir,roleId:done.roleId,now:w.now()}),null)
 assert.equal(expression.list({dir:w.dir}).find(row=>row.id===id).status,'said')
})
test('source-review-required work refuses missing or stale receipts at reread and final completion',t=>{
 const w=world(t,{reviewed:true}),p=w.current()
 assert.equal(w.phase('reread',{noIssues:true,reason:'旧noIssues不能替代覆盖'}),null)
 const review=w.review();assert.ok(w.phase('reread',{noIssues:true,reason:'完整检查',claimReview:review.receipt,claimRevision:0}))
 assert.ok(w.phase('revise',{changed:false,reason:'保留',claimReview:review.receipt,claimRevision:0}))
 assert.ok(w.phase('close',{checks:['绑定一致'],claimReview:review.receipt,claimRevision:0}))
 let done=w.finish();assert.equal(returns.verified(done),true)
 for(const change of [value=>{value.workPlan.claimReview=null},value=>{value.workPlan.claimRevision=1},value=>{value.roleId='other-role'}]){
  const altered=JSON.parse(JSON.stringify(done));change(altered);assert.equal(activity.completeEvidence(altered,w.now()),false)
 }
 fs.appendFileSync(w.file,'外部编辑')
 done=activity.current(w.dir);assert.equal(returns.verified(done),false);assert.equal(activity.workProjection(done).saved,false)
 assert.equal(activity.workProjection(done).savedCjkChars,null)
 assert.equal(p.workPlan.claimReview,null)
})
test('losing a plan marker cannot downgrade receipt-bearing work and unknown versions are refused',t=>{
 const w=world(t,{reviewed:true}),review=w.review()
 const current=w.current();delete current.workPlan.sourceReviewVersion
 fs.writeFileSync(activity.currentFile(w.dir),JSON.stringify(current))
 assert.equal(w.phase('reread',{noIssues:true,reason:'丢失marker后仍不能用旧noIssues'}),null)
 assert.ok(w.phase('reread',{noIssues:true,reason:'完整审查',claimReview:review.receipt,claimRevision:0}))
 assert.ok(w.phase('revise',{changed:false,reason:'保留',claimReview:review.receipt,claimRevision:0}))
 assert.ok(w.phase('close',{checks:['绑定一致'],claimReview:review.receipt,claimRevision:0}))
 const done=w.finish();assert.equal(returns.verified(done),true)
 const missing=JSON.parse(JSON.stringify(done));delete missing.workPlan.sourceReviewVersion;missing.workPlan.claimReview=null
 assert.equal(activity.completeEvidence(missing,w.now()),false,'phase sidecar still requires the final review after losing the plan marker')
 const partial=JSON.parse(JSON.stringify(done));delete partial.workPlan.sourceReviewVersion;delete partial.workPlan.claimReview;delete partial.workPlan.claimRevision
 assert.equal(activity.completeEvidence(partial,w.now()),false,'new phase metadata cannot fall back to the legacy completion gate')
 for(const version of [0,2,'1']){
  const altered=JSON.parse(JSON.stringify(done));altered.workPlan.sourceReviewVersion=version
  assert.equal(activity.completeEvidence(altered,w.now()),false);assert.equal(activity.workProjection(altered).sourceReviewStatus,'unreviewed')
 }
 const unknownRow=JSON.parse(JSON.stringify(done));unknownRow.workPlan.phases[0].sourceReviewVersion=2
 assert.equal(activity.completeEvidence(unknownRow,w.now()),false)
 const unknownPending=JSON.parse(JSON.stringify(done));unknownPending.workPlan.pendingPhase={sourceReviewVersion:2}
 assert.equal(activity.completeEvidence(unknownPending,w.now()),false)
})
test('a continued draft increments its body revision while duplicate save retries keep its revision',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-writing-revision-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const file=path.join(dir,'note.md'),first='第一个想法。',second='另一个想法。',now=1795838400000
 const p=activity.begin({dir,roleId:'fixture-role',kind:'write',supervised:true,targetChars:1000,now})
 fs.writeFileSync(file,first);activity.step(p.activityId,{dir,now,artifactRef:activity.artifactSnapshot(file,dir),depth:'written'})
 assert.equal(activity.noteWritten(p.activityId,{dir,text:first,now,sourceReviewVersion:1}).workPlan.claimRevision,0)
 assert.equal(activity.noteWritten(p.activityId,{dir,text:first,now,sourceReviewVersion:1}).workPlan.claimRevision,0)
 fs.appendFileSync(file,second);activity.step(p.activityId,{dir,now,artifactRef:activity.artifactSnapshot(file,dir),depth:'written'})
 const next=activity.noteWritten(p.activityId,{dir,text:second,now,sourceReviewVersion:1})
 assert.equal(next.workPlan.claimRevision,1);assert.equal(next.workPlan.claimReview,null)
 assert.equal(activity.noteWritten(p.activityId,{dir,text:second,now,sourceReviewVersion:1}).workPlan.claimRevision,1)
})
test('legacy inflight source review preserves its old source bytes and blocks unresolved completion',t=>{
 const w=world(t);assert.ok(w.phase('reread',{noIssues:true,reason:'原来的编辑判断'}))
 const p=w.current(),file=activity.currentFile(w.dir),evidence='旧用户讲述：故事里有一双鞋。'
 p.workPlan.grounding={evidence,sha256:hash(evidence),at:1795838400000};fs.writeFileSync(file,JSON.stringify(p))
 const before=JSON.parse(JSON.stringify(p.workPlan.phases)),review=w.review('author-fact')
 w.resume();const saved=activity.noteClaimReview(p.activityId,{dir:w.dir,claimReview:review.receipt,claimRevision:0,sourceReviewVersion:1,now:w.now()})
 assert.ok(saved);assert.equal(saved.workPlan.grounding.evidence,evidence);assert.equal(saved.workPlan.grounding.sha256,hash(evidence))
 assert.equal(saved.workPlan.legacySourceReviewBlocked,true);assert.equal(saved.workPlan.phases.length,before.length)
 assert.equal(saved.workPlan.phases.at(-1).noIssues,true,'old editorial opinion is retained, not silently rewritten')
 assert.equal(activity.completeEvidence(saved,w.now()+86400000),false);assert.equal(activity.workProjection(saved).sourceReviewStatus,'needs-revision')
})
test('a failed corrective review retains one exact editable candidate without changing committed work',t=>{
 const w=world(t,{reviewed:true}),review=w.review('author-fact')
 assert.ok(w.phase('reread',{claimReview:review.receipt,claimRevision:0,noIssues:false,finding:keyboard,reason:'缺少身体证据'}))
 const p=w.resume(),before=fs.readFileSync(w.file,'utf8'),scoped=workfile.replaceScoped(before,p.workPlan.chunks,'我还是想把'+shoe+'留在故事里。')
 const args={dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'fresh review JSON malformed',claimRevision:1,claimReview:null}
 const saved=activity.noteReviewCandidate(p.activityId,args);assert.ok(saved);assert.equal(fs.readFileSync(w.file,'utf8'),before)
 assert.equal(saved.workPlan.reviewCandidate.next,scoped.next);assert.equal(saved.workPlan.reviewCandidate.claimReview,null)
 const reloaded=activity.current(w.dir);assert.equal(reloaded.workPlan.reviewCandidate.afterSha256,hash(scoped.next))
 assert.ok(activity.noteReviewCandidate(p.activityId,args));assert.equal(activity.noteReviewCandidate(p.activityId,{...args,next:scoped.next+'不同输出'}),null)
 assert.equal(activity.completeEvidence(saved,w.now()+86400000),false)
 const block=activity.blockOf(reloaded,{now:w.now()})
 assert.ok(block.includes(shoe));assert.match(block,/document世界/)
 assert.ok(!block.includes('我还是想把'),'an uncommitted corrective candidate is not presented as the saved document')
})
test('reviewed revision freezes its new receipt with the exact pending candidate before artifact rename',t=>{
 const w=world(t,{reviewed:true}),initial=w.review('reflection',{editorial:{noIssues:false,quote:keyboard,reason:'修改开头表达'}})
 assert.ok(w.phase('reread',{claimReview:initial.receipt,claimRevision:0,noIssues:false,finding:keyboard,reason:'修改开头表达'}))
 const p=w.resume(),before=fs.readFileSync(w.file,'utf8'),scoped=workfile.replaceScoped(before,p.workPlan.chunks,'我想把这个故事的开头写得简洁些。')
 const review=receiptFor(p,workfile.scopedBody(scoped.next,scoped.chunks),scoped.chunks,1)
 assert.equal(activity.stageRevision(p.activityId,{dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'改写',claimReview:initial.receipt,claimRevision:1}),null)
 const staged=activity.stageRevision(p.activityId,{dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'改写',claimReview:review.receipt,claimRevision:1})
 assert.ok(staged);assert.equal(staged.workPlan.pendingPhase.next,scoped.next)
 assert.equal(staged.workPlan.pendingPhase.claimReview.receiptSha256,review.receipt.receiptSha256)
 assert.equal(staged.workPlan.pendingPhase.claimRevision,1);assert.equal(fs.readFileSync(w.file,'utf8'),before)
 assert.ok(require('../src/main/companion/workCommit').commit({abs:w.file,before,next:scoped.next}).ok)
 const recovered=activity.reconcile({dir:w.dir,bootAt:w.now()+1,now:w.now()+1}).proj
 assert.equal(recovered.artifactRef.sha256,hash(scoped.next));assert.equal(recovered.workPlan.pendingPhase.claimReview.receiptSha256,review.receipt.receiptSha256)
})
test('a legacy pending candidate gains one bound review without changing before/after-rename bytes',t=>{
 for(const afterRename of [false,true]){
  const w=world(t);assert.ok(w.phase('reread',{noIssues:false,finding:keyboard,reason:'旧编辑发现'}))
  const p=w.resume(),before=fs.readFileSync(w.file,'utf8'),scoped=workfile.replaceScoped(before,p.workPlan.chunks,'我想把这个故事的开头写得简洁些。')
  assert.ok(activity.stageRevision(p.activityId,{dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'旧的精确候选'}))
  const oldPending=JSON.parse(JSON.stringify(activity.current(w.dir).workPlan.pendingPhase))
  if(afterRename)assert.ok(require('../src/main/companion/workCommit').commit({abs:w.file,before,next:scoped.next}).ok)
  const bytes=fs.readFileSync(w.file,'utf8'),review=receiptFor(p,workfile.scopedBody(scoped.next,scoped.chunks),scoped.chunks,1)
  const args={dir:w.dir,now:w.now(),sourceReviewVersion:1,claimRevision:1,claimReview:review.receipt}
  const saved=activity.attachPendingClaimReview(p.activityId,args);assert.ok(saved)
  assert.equal(saved.workPlan.claimRevision,0);assert.equal(saved.workPlan.pendingPhase.claimRevision,1)
  assert.equal(saved.workPlan.pendingPhase.next,oldPending.next);assert.deepEqual(saved.workPlan.pendingPhase.chunks,oldPending.chunks)
  assert.equal(saved.workPlan.pendingPhase.beforeSha256,oldPending.beforeSha256);assert.equal(saved.workPlan.pendingPhase.afterSha256,oldPending.afterSha256)
  assert.equal(saved.workPlan.pendingPhase.claimReview.receiptSha256,review.receipt.receiptSha256)
  assert.equal(fs.readFileSync(w.file,'utf8'),bytes);assert.equal(activity.attachPendingClaimReview(p.activityId,args),null,'new contract cannot reenter legacy attachment')
 }
})
test('legacy pending malformed/unsupported review records one failed attempt and refuses changed candidates',t=>{
 for(const malformed of [false,true]){
  const w=world(t);assert.ok(w.phase('reread',{noIssues:false,finding:keyboard,reason:'旧发现'}))
  const p=w.resume(),before=fs.readFileSync(w.file,'utf8'),scoped=workfile.replaceScoped(before,p.workPlan.chunks,shoe)
  assert.ok(activity.stageRevision(p.activityId,{dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'旧候选'}))
  const review=malformed?null:receiptFor(p,shoe,scoped.chunks,1,'author-fact')
  const args={dir:w.dir,now:w.now(),sourceReviewVersion:1,claimRevision:1,claimReview:review?.receipt||null,reviewFailure:malformed?'review-format-invalid':'unsupported-author-physical-claim'}
  const saved=activity.attachPendingClaimReview(p.activityId,args);assert.ok(saved)
  assert.equal(saved.workPlan.pendingPhase.claimReviewAttempted,true);assert.equal(saved.workPlan.pendingPhase.status,'needs-review')
  assert.equal(saved.workPlan.pendingPhase.next,scoped.next);assert.equal(fs.readFileSync(w.file,'utf8'),before)
  assert.equal(activity.attachPendingClaimReview(p.activityId,args),null)
  assert.equal(activity.completeEvidence(saved,w.now()+86400000),false)
 }
 const w=world(t);assert.ok(w.phase('reread',{noIssues:false,finding:keyboard,reason:'旧发现'}))
 const p=w.resume(),before=fs.readFileSync(w.file,'utf8'),scoped=workfile.replaceScoped(before,p.workPlan.chunks,'我想换一个故事开头。')
 assert.ok(activity.stageRevision(p.activityId,{dir:w.dir,now:w.now(),next:scoped.next,chunks:scoped.chunks,reason:'旧候选'}))
 const review=receiptFor(p,workfile.scopedBody(scoped.next,scoped.chunks),scoped.chunks,1)
 const changed=activity.current(w.dir);changed.workPlan.pendingPhase.next+='外部改变';fs.writeFileSync(activity.currentFile(w.dir),JSON.stringify(changed))
 assert.equal(activity.attachPendingClaimReview(p.activityId,{dir:w.dir,sourceReviewVersion:1,claimRevision:1,claimReview:review.receipt}),null)
 assert.equal(fs.readFileSync(w.file,'utf8'),before)
})
test('a corrective generation is reserved once and invalid output remains durable after reload',t=>{
 const w=world(t,{reviewed:true}),review=w.review('author-fact')
 assert.ok(w.phase('reread',{claimReview:review.receipt,claimRevision:0,noIssues:false,finding:keyboard,reason:'身体动作没有证据'}))
 const p=w.resume(),before=fs.readFileSync(w.file,'utf8')
 assert.equal(activity.noteCorrectionAttempt(p.activityId,{dir:w.dir,status:'invalid-output',raw:'没有开始的输出'}),null)
 const reserved=activity.noteCorrectionAttempt(p.activityId,{dir:w.dir,now:w.now(),status:'started',reason:'改写来源归属'})
 assert.ok(reserved);assert.equal(reserved.workPlan.correctionAttempt.beforeSha256,hash(before));assert.equal(reserved.workPlan.correctionAttempt.claimRevision,1)
 assert.equal(activity.noteCorrectionAttempt(p.activityId,{dir:w.dir,status:'started'}),null)
 const invalid=activity.noteCorrectionAttempt(p.activityId,{dir:w.dir,now:w.now(),status:'invalid-output',raw:'x'.repeat(14000),reason:'patch-format-invalid'})
 assert.ok(invalid);assert.equal(invalid.workPlan.correctionAttempt.raw.length,12000);assert.equal(fs.readFileSync(w.file,'utf8'),before)
 const reloaded=activity.current(w.dir);assert.equal(reloaded.workPlan.correctionAttempt.status,'invalid-output')
 assert.equal(activity.noteCorrectionAttempt(p.activityId,{dir:w.dir,status:'started'}),null)
 const partial=JSON.parse(JSON.stringify(reloaded));delete partial.workPlan.sourceReviewVersion
 assert.equal(activity.claimReviewContract(partial).required,true)
 assert.equal(activity.workProjection(reloaded).promoteAuthorFacts,false)
})
test('other activity kinds and project returns retain their existing projection',()=>{
 for(const p of [{kind:'cook'},{kind:'files'},{kind:'write',goal:{type:'project'}}])assert.equal(activity.workProjection(p),null)
 const p={activityId:'fixture',kind:'files',status:'done',updatedAt:1000,progress:{text:'重读了《资料.md》'},depth:'skimmed'}
 assert.match(activity.blockOf(p,{now:1000}),/重读了《资料.md》/)
})
