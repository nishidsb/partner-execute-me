'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm')
const {createRequire}=require('node:module'),{createHash}=require('node:crypto')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),memory=require('../src/main/companion/memory'),character=require('../src/main/companion/character')
const host=require('../src/main/companion/memorySourceHost'),sink=require('../src/main/companion/memorySourceSink'),review=require('../src/main/companion/review'),contract=require('../src/shared/memorySource.cjs')
const {createExperienceQueue}=require('../src/main/companion/experienceQueue'),{createExperienceDistiller}=require('../src/main/companion/experienceDistiller'),{createReviewEnqueuer}=require('../src/main/companion/reviewEnqueuer')
const indexPath=path.join(__dirname,'../src/main/companion/index.js'),localRequire=createRequire(indexPath)
const sha=value=>createHash('sha256').update(value).digest('hex')
function setup(t,{auto=true}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-work-host-')),workspace=path.join(dir,'workspace'),base=path.join(dir,'characters'),roleId='work-host-role',file=path.join(workspace,'note.md')
 const prior=character.base;character.base=()=>base;fs.mkdirSync(workspace,{recursive:true})
 t.after(()=>{activity.setFinishSink(null);character.base=prior;fs.rmSync(dir,{recursive:true,force:true})})
 const body='故事里，修鞋铺的门口放着一双不合脚的鞋。我想让开头留白，下一稿再决定要不要补街景。',prefix='## 数字作品\n'
 fs.writeFileSync(file,prefix+body+'\n');fs.writeFileSync(path.join(workspace,'PARTNER.md'),'用户当前约定：可以直接夸奖。')
 let now=1795838400000,currentRole=roleId,modelCalls=0,pokes=0
 const scope={workspace,roleId},pending=[]
 const enqueueReview=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:auto}),applyReviewItem:(item,s)=>sink.apply(item,s,{memory,characterBase:base,revalidate:(source,envelope)=>host.current(source,envelope)})})
 const distill=createExperienceDistiller({chatOnce:async()=>{modelCalls++;throw Error('completed work must use zero model calls')},enqueueReview})
 const queue=createExperienceQueue({process:distill})
 const wrappedQueue={enqueue:input=>{const promise=queue.enqueue(input);pending.push(promise);return promise}}
 const source=fs.readFileSync(process.env.RYZA_WORK_HOST_BASELINE||indexPath,'utf8'),helper=source.indexOf('function noteActivityWorkMemory (proj) {'),done=source.indexOf('function noteActivityDone (proj) {'),end=source.indexOf('/** 「她问了',done)
 assert.ok(done>=0&&end>done,'test uses the actual existing host completion function')
 const context={require:localRequire,memorySources:contract,experienceDistillQueue:wrappedQueue,curRoleId:()=>currentRole,curWsDir:workspace,getChatter:()=>({poke:()=>{pokes++}}),log:()=>{},Promise}
 vm.createContext(context);vm.runInContext(source.slice(helper>=0?helper:done,end)+'\nthis.completed=noteActivityDone;this.remember=typeof noteActivityWorkMemory===\'function\'?noteActivityWorkMemory:null',context)
 const p=activity.begin({dir:workspace,workspace,roleId,kind:'write',targetChars:1,supervised:true,now})
 activity.step(p.activityId,{dir:workspace,now,artifactRef:activity.artifactSnapshot(file,workspace),depth:'written',text:'已保存数字作品'})
 activity.noteWritten(p.activityId,{dir:workspace,now,text:body,baseSha256:sha(prefix)})
 function phase(name,extra={}){let cur=activity.current(workspace);now=Math.max(now,cur.workPlan.nextAt||0);activity.resume(cur.activityId,{dir:workspace,now});cur=activity.current(workspace);activity.notePhase(cur.activityId,{dir:workspace,now,phase:name,inputSha256:cur.workPlan.phases.at(-1)?.outputSha256||cur.workPlan.draftBaseSha256,outputSha256:cur.artifactRef.sha256,...extra})}
 phase('draft')
 function finish({silent=false}={}){phase('reread',{noIssues:true,reason:'保留作品，不认证作者亲历'});phase('revise',{changed:false,reason:'保留开头留白'});phase('close',{checks:['阶段与文件一致']});const cur=activity.current(workspace);now=Math.max(now,cur.workPlan.finishAfterAt||0);activity.resume(cur.activityId,{dir:workspace,now});return activity.finish(cur.activityId,{dir:workspace,now,status:'done',silent,text:'作品收尾',completionEvidence:{type:'work-unit-complete',source:'saved-phase-receipts'}})}
 async function settle(){await Promise.all(pending);assert.equal(queue.status().running,false)}
 return{workspace,roleId,scope,file,body,base,context,finish,settle,pending,setRole:r=>{currentRole=r},calls:()=>modelCalls,pokes:()=>pokes}
}
test('actual finish callback reaches the durable queue and final attributed memory, independently of user contact',async t=>{
 const w=setup(t);activity.setFinishSink(w.context.completed);const completed=w.finish();assert.equal(returns.verified(completed),true);await w.settle()
 const rows=memory.get(w.roleId).events;assert.equal(rows.length,2,'both saved operation and concrete document must reach final memory')
 assert.deepEqual(rows.map(e=>e.sourceProjection.world),['author-operation','document']);assert.ok(rows[1].text.includes(w.body));assert.ok(!rows[0].text.includes('不合脚'))
 assert.equal(w.calls(),0);assert.equal(review.load(w.workspace).filter(r=>r.status==='applied').length,2)
 assert.equal(fs.readFileSync(path.join(w.workspace,'PARTNER.md'),'utf8'),'用户当前约定：可以直接夸奖。')
 const summary=memory.summaryText(w.roleId,'鞋子');assert.match(summary,/document/);assert.ok(summary.includes('故事里'))
 assert.equal(memory.summaryText(w.roleId,'帽子'),'','the lexical suffix rule cannot admit a different object from a shared topic')
 assert.equal(memory.execTool(w.roleId,'recall_memory',{query:'帽子'}),'没有相关记忆')
 const hits=memory.get(w.roleId).events.map(e=>e.hits);w.context.completed(activity.current(w.workspace));await w.settle();assert.equal(memory.get(w.roleId).events.length,2);assert.deepEqual(memory.get(w.roleId).events.map(e=>e.hits),hits)
})
test('boot recovery uses the exact current completed work and cannot publish after role or file drift',async t=>{
 const w=setup(t),completed=w.finish({silent:true});assert.equal(memory.get(w.roleId).events.length,0)
 assert.equal(typeof w.context.remember,'function');const result=await w.context.remember(completed);assert.equal(result.ok,true);await w.settle();assert.equal(memory.get(w.roleId).events.length,2)
 w.setRole('other-role');assert.equal((await w.context.remember(completed)).reason,'stale-activity-scope');w.setRole(w.roleId)
 fs.appendFileSync(w.file,'外部修订');assert.equal((await w.context.remember(completed)).reason,'no-completed-work-source');assert.equal(memory.get(w.roleId).events.length,2)
 const index=fs.readFileSync(indexPath,'utf8');assert.match(index,/noteActivityWorkMemory\(activity\.current\(wsDir\)\)/,'actual syncInner recovery is wired, not just a test helper')
})
test('pending work proposals revalidate the real artifact before manual approval and preserve unrelated current facts',async t=>{
 const w=setup(t,{auto:false});activity.setFinishSink(w.context.completed);w.finish();await w.settle();assert.equal(memory.get(w.roleId).events.length,0)
 const items=review.load(w.workspace);assert.equal(items.length,2);fs.appendFileSync(w.file,'真实文件已改变')
 for(const item of items){const decision=review.decide(items,item.id,'approve');review.save(w.workspace,decision.items);const result=sink.apply(decision.item,w.scope,{memory,characterBase:w.base,revalidate:(source,envelope)=>host.current(source,envelope)});assert.equal(result.committed,false);assert.equal(result.reason,'memory-source-stale')}
 assert.equal(memory.get(w.roleId).events.length,0);assert.equal(w.calls(),0)
})
