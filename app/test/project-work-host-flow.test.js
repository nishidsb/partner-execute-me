'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto'),{createRequire}=require('node:module')
const indexPath=path.join(__dirname,'../src/main/companion/index.js'),localRequire=createRequire(indexPath),source=fs.readFileSync(indexPath,'utf8')
const projects=localRequire('./projects'),stageRunner=localRequire('./stageRunner'),activity=localRequire('./activity'),returns=localRequire('./activityReturn'),bridge=localRequire('./activityWorkMemory'),memory=localRequire('./memory'),character=localRequire('./character'),autonomy=localRequire('./autonomy'),expression=localRequire('./expression'),discussion=localRequire('./workDiscussion'),host=localRequire('./memorySourceHost'),sink=localRequire('./memorySourceSink'),review=localRequire('./review'),contract=localRequire('../../shared/memorySource.cjs')
const {createExperienceQueue}=localRequire('./experienceQueue'),{createExperienceDistiller}=localRequire('./experienceDistiller'),{createReviewEnqueuer}=localRequire('./reviewEnqueuer')
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex')
const {setup}=require('./helpers/project-work-host-fixture.cjs')

for(const type of ['research','organize','collection'])test(type+' actual host completes its source-bound work memory and specific return topic',async t=>{
 const w=setup(t,{type}),p=await w.finish(),done=projects.load(w.ws).done[0],envelope=bridge.createEnvelope(p);assert.ok(envelope,'original host audit RED: completed project must have a source envelope')
 assert.equal(contract.validate(envelope,w.scope).ok,true);assert.equal(envelope.policy,'work-only');assert.equal(envelope.sources.length,2);for(const s of envelope.sources)assert.equal(host.current(s,envelope),true)
 const rows=w.rows().filter(e=>e.sourceProjection);assert.equal(rows.length,2);assert.deepEqual(rows.map(e=>e.sourceProjection.world),['author-operation','document']);assert.ok(!rows[0].text.includes('故事里的雨'));assert.ok(rows[1].text.includes('故事里的雨'));assert.equal(rows[1].sourceProjection.promoteAuthorFacts,false);assert.equal(w.memoryCalls(),0)
 assert.equal(w.requests.length,4);assert.equal(new Set(w.requests.map(r=>r.type)).size,1);assert.equal(w.requests[0].type,type)
 const d=activity.workDiscussion(p);assert.ok(d);assert.equal(d.binding.projectId,done.id);assert.equal(d.binding.projectRevision,done.completionRevision);assert.equal(d.binding.inputSha256,done.materialSnapshot.inputSha256);assert.equal(d.excerpt.world,'document');assert.equal(d.jointExperienceVerified,false)
 const c=returns.pending({dir:w.ws,roleId:w.roleId,now:w.now()});assert.ok(c?.data.workDiscussion);for(const prompt of [c.block,expression.evidenceOf(c,{dir:w.ws,now:w.now()}),expression.pendingBlock({dir:w.ws,now:w.now()}),activity.blockOf(p,{now:w.now()})]){assert.match(prompt,/故事里的雨/);assert.match(prompt,/document/);assert.match(prompt,/现实经历|现实亲历|现实事件/)}
 const copies=fs.readdirSync(path.join(w.shared,'莱莎的作品'));assert.equal(copies.length,1);assert.equal(sha(fs.readFileSync(path.join(w.shared,'莱莎的作品',copies[0]),'utf8')),sha(fs.readFileSync(w.artifact(),'utf8')))
 const before=expression.list({dir:w.ws}).find(e=>e.id===c.id);assert.notEqual(before.status,'said','copying a file does not consume the return');assert.equal(returns.delivered({dir:w.ws,roleId:w.roleId,candidate:c,receipt:{displayed:false,playbackStarted:false},text:'fixture',now:w.now()}),false)
 assert.equal(fs.readFileSync(path.join(w.ws,'PARTNER.md'),'utf8'),'用户当前约定：可以直接夸奖。');assert.equal(w.rows().filter(e=>e.source==='project').length,1)
 const summary=memory.summaryText(w.roleId,'归置');assert.match(summary,/document/);assert.match(summary,/主题|时间/)
})
test('project boot recovery and duplicate completion reuse the exact queue/source keys without new memory hits',async t=>{
 const w=setup(t,{silent:true}),p=await w.finish();assert.equal(w.rows().filter(e=>e.sourceProjection).length,0);assert.equal((await w.ctx.remember(p)).ok,true);await w.settle();assert.equal(w.rows().filter(e=>e.sourceProjection).length,2);const hits=w.rows().map(e=>e.hits);w.ctx.completed(p);await w.settle();assert.equal(w.rows().filter(e=>e.sourceProjection).length,2);assert.deepEqual(w.rows().map(e=>e.hits),hits);w.setRole('other-role');assert.equal((await w.ctx.remember(p)).reason,'stale-activity-scope')
})
for(const target of ['source','artifact','project','activity'])test('pending project memory and topic reject '+target+' drift against current authority',async t=>{
 const w=setup(t,{auto:false}),p=await w.finish(),envelope=bridge.createEnvelope(p);assert.ok(envelope);const proposals=review.load(w.ws);assert.equal(proposals.length,2)
 if(target==='source')fs.appendFileSync(w.sourceFile,'新来源字节');if(target==='artifact')fs.appendFileSync(w.artifact(),'外部改动');if(target==='project'){const s=projects.load(w.ws);s.done[0].materialDecision.items[0].reason='未经核验的新决定';projects.save(w.ws,s)}if(target==='activity')fs.writeFileSync(activity.currentFile(w.ws),'{bad')
 assert.equal(bridge.createEnvelope(p),null);for(const s of envelope.sources)assert.equal(host.current(s,envelope),false);assert.equal(returns.pending({dir:w.ws,roleId:w.roleId,now:w.now()}),null)
 for(const item of proposals){const r=review.decide(review.load(w.ws),item.id,'approve');assert.ok(Array.isArray(review.save(w.ws,r.items)));const result=sink.apply(r.item,w.scope,{memory,characterBase:w.base,revalidate:(s,e)=>host.current(s,e)});assert.equal(result.committed,false);assert.equal(result.reason,'memory-source-stale')};assert.equal(w.rows().filter(e=>e.sourceProjection).length,0)
})
test('project discussion rejects changed scope, revision, excerpt and decision even after resealing',async t=>{
 const w=setup(t),p=await w.finish(),d=activity.workDiscussion(p);assert.ok(d);assert.equal(discussion.validate(d,{roleId:'other'}).ok,false);assert.equal(discussion.validate(d,{workspace:path.join(w.ws,'other')}).ok,false)
 const c=returns.pending({dir:w.ws,roleId:w.roleId,now:w.now()});for(const mutate of [x=>{x.binding.projectRevision='0'.repeat(64)},x=>{x.excerpt.text='伪造的桌边经历'},x=>{x.decisions[0].reason='没有来源的新理由'}]){const bad=JSON.parse(JSON.stringify(d));mutate(bad);const {discussionSha256,...payload}=bad;bad.discussionSha256=sha(payload);assert.equal(discussion.validate(bad).ok,false);assert.ok(!expression.evidenceOf({...c,data:{...c.data,workDiscussion:bad}},{dir:w.ws,now:w.now()}).includes('故事里的雨'))}
 for(const changes of [{projectId:'other-project'},{projectRevision:'0'.repeat(64)},{workDiscussionVersion:2}])assert.ok(!expression.evidenceOf({...c,data:{...c.data,...changes}},{dir:w.ws,now:w.now()}).includes('故事里的雨'))
})
test('a project return is consumed only by a valid actual delivery receipt',async t=>{
 const w=setup(t),p=await w.finish(),c=returns.pending({dir:w.ws,roleId:w.roleId,now:w.now()});assert.ok(c?.data.workDiscussion);assert.equal(returns.delivered({dir:w.ws,roleId:w.roleId,candidate:c,receipt:{displayed:true,traceId:'synthetic-receipt'},text:'我在材料里比较了两种归置标准。',now:w.now()+1}),true);assert.equal(returns.pending({dir:w.ws,roleId:w.roleId,now:w.now()+2}),null);assert.equal(activity.current(w.ws).returnEvent.status,'said');assert.equal(bridge.createEnvelope(p).binding.snapshotSha256,bridge.createEnvelope(activity.current(w.ws)).binding.snapshotSha256)
})
test('a healthy later activity may recall the retained completed project without inventing a new completion',async t=>{
 const w=setup(t),p=await w.finish(),before=bridge.createEnvelope(p);assert.ok(before);activity.begin({dir:w.ws,roleId:w.roleId,kind:'files',now:w.now()});assert.equal(bridge.createEnvelope(p).binding.snapshotSha256,before.binding.snapshotSha256);assert.ok(activity.discussionForActivity({dir:w.ws,roleId:w.roleId,activityId:p.activityId}));assert.equal((await w.ctx.remember(p)).ok,true);await w.settle();assert.equal(w.rows().filter(e=>e.sourceProjection).length,2)
})
test('resealed project memory envelopes cannot change the operation, parents, identity or source policy',async t=>{
 const w=setup(t),p=await w.finish(),e=bridge.createEnvelope(p);assert.ok(e)
 for(const mutate of [x=>{x.sources[0].text='现实桌边下雨了'},x=>{x.sources[1].parents=[]},x=>{x.sources[1].recordRef=JSON.stringify({type:'activity-work',activityId:p.activityId,lane:'document',projectId:'other-project'})},x=>{x.jobId+=':other'},x=>{x.policy='derived-expression'}]){
  const input={...e.binding,policy:e.policy,sources:JSON.parse(JSON.stringify(e.sources))};mutate(input);const forged=contract.create(input);assert.equal(contract.validate(forged).ok,true);assert.ok(forged.sources.every(s=>!host.current(s,forged)))
 }
})
test('legacy project candidate refresh adds the actual topic without reopening a claim or changing its TTL',async t=>{
 const w=setup(t,{silent:true}),p=await w.finish(),done=projects.load(w.ws).done[0],id='project:'+done.id+':'+done.completionRevision
 expression.raise({dir:w.ws,workspace:w.ws,roleId:w.roleId,id,kind:'activity-done',now:w.now(),sourceAt:p.finishedAt,evidence:[{label:'旧混淆',value:'我现实桌边有雨'}],data:{activityId:p.activityId,projectId:done.id,projectRevision:done.completionRevision}})
 expression.claim({dir:w.ws,workspace:w.ws,roleId:w.roleId,id,by:'fixture',generation:'g1',now:w.now()});const before=expression.list({dir:w.ws})[0],fresh=returns.raise(p,{now:w.now()+1}),after=expression.list({dir:w.ws})[0]
 assert.equal(fresh.status,'claimed');assert.equal(after.status,'claimed');assert.equal(after.expiresAt,before.expiresAt);assert.equal(after.claimedAt,before.claimedAt);assert.equal(after.updatedAt,before.updatedAt);assert.ok(after.data.workDiscussion);const prompt=expression.evidenceOf(after,{dir:w.ws,now:w.now()+2});assert.ok(!prompt.includes('我现实桌边有雨'));assert.ok(prompt.includes('故事里的雨'))
})
for(const type of ['research','organize','collection'])test(type+' next real planning request receives host recall as background with file-bound material authority',async t=>{
 const w=setup(t,{type});await w.finish();const memo=w.ctx.memo();assert.match(memo,/document/);assert.match(memo,/归置/);w.setMemo(memo)
 const state=projects.load(w.ws);state.active=projects.newProject('续比较归置标准',w.now(),type);projects.save(w.ws,state);w.ctx.projects.reset();await w.runNext();const next=w.requests[4];assert.ok(next);assert.ok(next.prompt.includes(memo));assert.equal(next.type,type);assert.equal(next.stage,'plan');const input=w.ctx.projects.active().materialSnapshot;assert.ok(input.sources.some(s=>s.path==='alpha.md'));assert.ok(input.sources.every(s=>s.world==='document'));assert.ok(input.sources.every(s=>!s.path.includes('memory-summary')));assert.equal(w.memoryCalls(),0)
})


// A rejected completed-work projection must reject links before reading their
// targets. Both the root and an internal artifact directory can be replaced
// after completion while preserving the original bytes and completion record.
for(const linkAt of ['owned-root','artifact-parent'])for(const consumer of ['envelope','return-verification'])test('completed project rejects linked '+linkAt+' before '+consumer+' reads its target',async t=>{
 const w=setup(t,{silent:true}),p=await w.finish(),link=linkAt==='owned-root'?w.space:path.dirname(w.artifact()),target=path.join(linkAt==='owned-root'?path.dirname(w.ws):w.space,'synthetic-linked-target'),backup=link+'-original'
 fs.cpSync(link,target,{recursive:true});fs.renameSync(link,backup)
 let linked=false;const originalRead=fs.readFileSync,reads=[]
 try{
  fs.symlinkSync(target,link,'junction');linked=true
  const realTarget=fs.realpathSync(target)
  fs.readFileSync=function(file,...args){
   if(typeof file==='string'){
    let actual;try{actual=fs.realpathSync(file)}catch{}
    if(actual&&(actual===realTarget||actual.startsWith(realTarget+path.sep)))reads.push(path.relative(realTarget,actual))
   }
   return originalRead.call(this,file,...args)
  }
  if(consumer==='envelope')assert.equal(bridge.createEnvelope(p),null)
  else assert.equal(returns.verified(p),false)
  assert.deepEqual(reads,[],'reject links before consuming linked artifact bytes')
 }finally{
  fs.readFileSync=originalRead
  if(linked)fs.unlinkSync(link)
  fs.renameSync(backup,link)
 }
})
