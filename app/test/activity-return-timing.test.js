'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),projects=require('../src/main/companion/projects'),projectWrite=require('../src/main/companion/projectWrite'),runner=require('../src/main/companion/stageRunner')
const proof=(kind,data)=>{if(process.env.RYZA_TIMING_EVIDENCE)fs.appendFileSync(process.env.RYZA_TIMING_EVIDENCE,JSON.stringify({kind,...data})+'\n')}
const {claimReply}=require('./helpers/writing-claim-reply')
function world({chars=1000,project=false,kind='write',providerWait=0}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-timing-')),space=path.join(dir,'her-space');fs.mkdirSync(space)
 let time=new Date(2026,10,26,12).getTime(),mono=0,body='字'.repeat(chars),gate={ok:true},role='r',calls=0,onSleep=null,onGenerate=null
 if(project){const s=projects.load(dir);s.active=projects.newProject('窗边的笔记',time,'writing');projects.save(dir,s)}
 const pj=projects.create({wsDir:()=>dir,now:()=>time,verifyArtifact:(sp,rel)=>{try{return fs.statSync(path.join(sp,rel)).size>0}catch{return false}}})
 const deps={cfgGet:()=>({talkFreeOn:true}),stage:new Proxy({},{get:()=>()=>{}}),roleId:()=>role,wsDir:()=>dir,spaceDir:()=>space,now:()=>time,monotonicNow:()=>mono,rand:()=>0.5,workSliceMs:60000,workGate:()=>gate,
  sleep:async ms=>{time+=ms;mono+=ms;onSleep?.(ms)},pickScene:()=>kind,writeTargetChars:chars,projects:()=>project?pj:null,spark:{release:()=>{},readGates:()=>({})},say:async()=>({displayed:true}),
  llm:{chatStreamWriting:async a=>{calls++;time+=providerWait;mono+=providerWait;onGenerate?.();return(!project&&claimReply(a))||{content:body}},chatStreamAuto:async()=>{throw Error('own writing must not use cloud')},chatOnce:async()=>{calls++;time+=providerWait;mono+=providerWait;onGenerate?.();return body}},llmCfg:()=>({baseUrl:'http://fixture',model:'fixture'})}
 const make=()=>runner.create(deps);let inst=make()
 return{dir,space,pj,deps,stop:()=>inst.stop(),run:()=>inst.runSession(),cur:()=>activity.current(dir),setBody:t=>{body=t},advance:ms=>{time+=ms;mono+=ms},gate:v=>{gate=v},role:v=>{role=v},onSleep:f=>{onSleep=f},onGenerate:f=>{onGenerate=f},restart:()=>{inst.stop();activity.reconcile({dir,bootAt:time+1,now:time+1});inst=make()},now:()=>time,calls:()=>calls}
}
test('AC06-A actual project stages never return until persisted close with artifact revision, then receipt consumes once',async()=>{
 const w=world({project:true}),seen=[];activity.setFinishSink(p=>{seen.push(p);returns.raise(p,{now:w.now()})})
 try{
  for(const text of ['写窗边的笔记，只记下一条真实线索。','窗边的纸页上留着一条线索，我重新看了一遍，决定把它记下来。','「一条线索」太泛，应该写具体一点。','窗边纸页留着一道铅笔印。我重读时停在那里，后来把前句改得更具体。']){
   w.setBody(text);await w.run();assert.notEqual(w.cur().status,'done');assert.equal(returns.pending({dir:w.dir,roleId:'r',now:w.now()}),null)
  }
  assert.equal(seen.length,0);w.setBody('【状态】完成\n这份笔记已重读并整理完毕。');await w.run()
  const p=w.cur();assert.equal(p.status,'done');assert.equal(p.completionEvidence.type,'project-complete');assert.equal(seen.length,1)
  const closed=projects.load(w.dir).done[0];assert.equal(closed.id,p.goal.projectId);assert.equal(closed.completionRevision,p.completionEvidence.projectRevision)
  proof('project-close',{intermediateReturns:0,terminal:p.status,depth:p.depth,completionType:p.completionEvidence.type,projectId:p.goal.projectId,projectRevision:p.completionEvidence.projectRevision,artifactSha256:p.artifactRef.sha256,projectReadback:true})
  const c=returns.pending({dir:w.dir,roleId:'r',now:w.now()});assert.ok(c);assert.equal(returns.delivered({dir:w.dir,roleId:'r',candidate:c,receipt:{displayed:false},now:w.now()}),false)
  assert.ok(returns.pending({dir:w.dir,roleId:'r',now:w.now()}));assert.equal(returns.delivered({dir:w.dir,roleId:'r',candidate:c,receipt:{displayed:true},now:w.now()}),true);assert.equal(returns.delivered({dir:w.dir,roleId:'r',candidate:c,receipt:{displayed:true},now:w.now()}),false)
  // The return is consumed once, but the completed project remains recallable
  // after a different active project replaces the single activity projection.
  assert.equal(returns.pending({dir:w.dir,roleId:'r',now:w.now()}),null)
  const archivedTitle=closed.title
  w.pj.block(['深海观察'])
  const newer=w.pj.active();assert.ok(newer);assert.notEqual(newer.title,archivedTitle)
  activity.begin({dir:w.dir,workspace:w.dir,roleId:'r',kind:'write',subject:newer.title,now:w.now()})
  const continuity=require('../src/main/companion/continuityContext')
  assert.deepEqual(continuity.select({workspace:w.dir,roleId:'r',query:'窗边的笔记',now:w.now()+1000}),{ownActivity:'',sharedExperience:''})
  const archivedRecall=w.pj.echoHintForQuery('窗边的笔记')
  assert.match(archivedRecall,/窗边的笔记/)
  assert.match(archivedRecall,/笔记/)
  assert.doesNotMatch(archivedRecall,/深海观察/) }finally{activity.setFinishSink(null)}
})
test('AC06-B 500/1000/2000 chars use paced persisted phases; model wait and offline gap do not become labor',async()=>{
 for(const chars of [500,1000,2000]){
  const w=world({chars,providerWait:300000});await w.run();const p=w.cur();assert.equal(p.workPlan.expectedMs,50*60000*chars/1000);assert.equal(p.workPlan.writtenChars,chars);assert.equal(p.status,'paused');assert.equal(p.workedMs,0)
  const id=p.activityId;w.advance(86400000);w.restart();assert.equal(w.cur().workedMs,0)
  await w.run();assert.equal(w.cur().activityId,id);assert.equal(w.calls(),({500:2,1000:2,2000:4})[chars],'saved unit is reread in sentence-owned bounded windows, not appended again');assert.equal(w.cur().workPlan.writtenChars,chars)
  for(let i=0;i<6&&w.cur().status!=='done';i++){w.advance(Math.max(0,w.cur().workPlan.nextAt-w.now()));await w.run()}
  assert.equal(w.cur().status,'done');assert.equal(w.cur().workedMs,0);assert.ok(returns.verified(w.cur()));assert.deepEqual(w.cur().workPlan.phases.map(x=>x.phase),['draft','reread','revise','close'])
  proof('writing-phases',{targetChars:chars,expectedPacingMs:p.workPlan.expectedMs,actualActiveMs:w.cur().workedMs,providerWaitMs:300000,providerCalls:w.calls(),offlineGapMs:86400000,sameActivityId:w.cur().activityId===id,storedChars:w.cur().workPlan.writtenChars})
 }
})

test('AC06-B cooking samples one 30-60min simulation window; rapid calls and wall clocks alone cannot complete',async()=>{
 const w=world({kind:'cook'});fs.writeFileSync(path.join(w.space,'模拟食谱.md'),'准备：核对模拟材料\n烹饪：按食谱检查步骤\n完成：核对收尾');w.setBody('这是桌宠模拟。'+ '按食谱检查该阶段并写下核对记录。'.repeat(5))
 for(let i=0;i<3;i++)await w.run();const first=w.cur(),target=first.workPlan.sampledDurationMs,id=first.activityId
 assert.ok(target>=30*60000&&target<=60*60000);assert.notEqual(first.status,'done');assert.equal(w.calls(),1)
 w.advance(7200000);assert.notEqual(w.cur().status,'done');assert.equal(w.cur().workedMs,0)
 for(let i=0;i<6&&w.cur().status!=='done';i++){w.advance(Math.max(0,w.cur().workPlan.nextAt-w.now()));await w.run()}
 const p=w.cur();assert.equal(p.activityId,id);assert.equal(p.status,'done');assert.equal(p.workedMs,0);assert.ok(returns.verified(p));assert.equal(w.calls(),3);assert.equal(p.workPlan.simulationMs,target)
 proof('cooking-simulation',{minMs:30*60000,maxMs:60*60000,sampledDurationMs:target,actualActiveMs:0,stageArtifacts:3,providerCalls:w.calls(),wallClockOnlyComplete:false,simulated:true})
})

test('AC06-B sleep/quiet/presence/resource and role interruption credit no unobserved work',async()=>{
 for(const why of ['user-sleep','explicit-quiet','presence-unknown','resource-busy']){
  const w=world();w.gate({ok:false,why});await w.run();assert.equal(w.calls(),0);assert.equal(w.cur()?.workedMs||0,0)
 }
 const w=world();w.onGenerate(()=>w.gate({ok:false,why:'user-sleep'}));await w.run();assert.notEqual(w.cur().status,'done');assert.equal(w.cur().workedMs,0)
})
test('AC06-A ordinary written depth or a clock-only done is insufficient completion evidence',()=>{
 const w=world(),file=path.join(w.space,'unit.md');fs.writeFileSync(file,'字'.repeat(1000));const s=fs.statSync(file),p=activity.begin({dir:w.dir,workspace:w.dir,roleId:'r',kind:'write',now:w.now()});activity.step(p.activityId,{dir:w.dir,now:w.now(),depth:'written',artifactRef:{path:file,bytes:s.size,mtime:s.mtimeMs},text:'片段保存'})
 activity.finish(p.activityId,{dir:w.dir,now:w.now()+99999999,status:'done'});assert.equal(returns.verified(w.cur()),false)
})
async function throughRevision(w){
 for(const text of ['只写窗边纸页上那道铅笔印。','窗边的纸页上留着一道铅笔印，我重新看了一遍，决定把它记下来。','「重新看了一遍」重复，应该写具体一点。','窗边纸页留着一道铅笔印。我读到那里停了一会，后来把前句改得更具体。']){w.setBody(text);await w.run()}
 assert.ok(w.pj.active());assert.equal(w.pj.active().stageIdx,4)
}
test('AC06-A close failure, stale artifact, conflicting commit, role/workspace and persisted revision mismatch refuse completion',async()=>{
 for(const mode of ['close-refused','artifact-conflict','role-switch','project-conflict','commit-conflict']){
  const w=world({project:true});await throughRevision(w);const file=path.join(w.space,projectWrite.fileRelOf(w.pj.active()))
  if(mode==='close-refused')w.setBody('【状态】继续\n还想再改。')
  else w.setBody('【状态】完成\n已经核对这份作品。')
  if(mode==='artifact-conflict')w.onGenerate(()=>fs.appendFileSync(file,'外部修改'))
  if(mode==='role-switch')w.onGenerate(()=>w.role('other'))
  if(mode==='project-conflict')w.onGenerate(()=>{const s=projects.load(w.dir);s.active.revision+=1;projects.save(w.dir,s)})
  if(mode==='commit-conflict'){
   const s=projects.load(w.dir);s.active.stageIdx=3;projects.save(w.dir,s);w.pj.reset();w.setBody('窗边纸页留着一道铅笔印。我再次核对那段文字，并把后半句改成具体的描述。');w.onGenerate(()=>fs.appendFileSync(file,'外部修改'))
  }
  await w.run();assert.notEqual(w.cur().status,'done',mode);assert.equal(returns.pending({dir:w.dir,roleId:'r',now:w.now()}),null,mode)
 }
 const w=world({project:true});await throughRevision(w);w.setBody('【状态】完成\n稿件收尾。');await w.run();const p=w.cur();assert.ok(returns.verified(p))
 assert.equal(returns.verified({...p,roleId:'other'}),false);assert.equal(returns.verified({...p,workspace:w.space}),false)
 const state=projects.load(w.dir);state.done[0].revision++;projects.save(w.dir,state);assert.equal(returns.verified(p),false)
})
test('AC06-A real project close enters unified chatter, keeps pending through gates/outlet failure/restart, receipt once and expiry/replacement reject late output',async()=>{
 const w=world({project:true});await throughRevision(w);w.setBody('【状态】完成\n整理完笔记。');await w.run();const p=w.cur(),candidate=returns.raise(p,{now:w.now()});assert.ok(candidate)
 w.restart();let gate={ok:false,why:'presence-unknown'},display=false,requests=0,exits=0
 const chatter=require('../src/main/companion/chatter').createChatter({now:w.now,free:()=>true,cfgGet:()=>({chatterVoiceOn:false}),state:()=>({}),presence:()=> 'here',eligibility:()=>gate,
  topicMaterial:()=>{const c=returns.pending({dir:w.dir,roleId:'r',now:w.now()});return c?{block:c.block,candidateId:c.id,returnCandidate:c}:''},
  chat:async()=>{requests++;return{content:'笔记整理好了，你想先看开头还是结尾？'}},say:async()=>{exits++;return{displayed:display,reason:display?'displayed':'transport-failed'}},
  onDelivered:d=>returns.delivered({dir:w.dir,roleId:'r',candidate:d.returnCandidate,receipt:d.receipt,text:d.text,now:w.now()})})
 chatter.start();try{
  for(const why of ['presence-unknown','user-sleep','explicit-quiet','resource-busy']){gate={ok:false,why};await chatter._tick();assert.ok(returns.pending({dir:w.dir,roleId:'r',now:w.now()}))}
  assert.equal(requests,0);gate={ok:true};await chatter._tick();assert.equal(exits,1);assert.ok(returns.pending({dir:w.dir,roleId:'r',now:w.now()}));display=true;await chatter._tick();assert.equal(exits,2);assert.equal(returns.pending({dir:w.dir,roleId:'r',now:w.now()}),null)
  assert.equal(returns.raise(p,{now:w.now()}).status,'said');assert.equal(returns.delivered({dir:w.dir,roleId:'other',candidate,receipt:{displayed:true},now:w.now()}),false)
  proof('project-unified-outlet',{gateReasons:['presence-unknown','user-sleep','explicit-quiet','resource-busy'],blockedRequests:0,exitAttempts:exits,failedAttemptConsumed:false,confirmedReceiptConsumed:true,restartPreserved:true,repeatReturn:false})
 }finally{chatter.stop()}
 const x=world({project:true});await throughRevision(x);x.setBody('【状态】完成\n笔记整理好了。');await x.run();const c=returns.raise(x.cur(),{now:x.now()});assert.ok(c);assert.equal(returns.pending({dir:x.dir,roleId:'r',now:x.now()+returns.TTL+1}),null)
 const y=world({project:true});await throughRevision(y);y.setBody('【状态】完成\n笔记整理好了。');await y.run();const old=returns.raise(y.cur(),{now:y.now()});activity.begin({dir:y.dir,roleId:'r',kind:'files',now:y.now()});assert.equal(returns.delivered({dir:y.dir,roleId:'r',candidate:old,receipt:{displayed:true},now:y.now()}),false)
})
test('AC06-B stage save failure, missing recipe, duplicate text, stopped work and clock suspension never manufacture completion',async()=>{
 const missing=world({kind:'cook'});await missing.run();assert.equal(missing.cur().pauseWhy,'no-recipe');assert.equal(missing.calls(),0)
 const fail=world({kind:'cook'});fs.writeFileSync(path.join(fail.space,'模拟食谱.md'),'准备 烹饪 完成');fail.setBody('这是模拟。'+'核对阶段过程。'.repeat(12));fail.deps.workIo={writeFile:()=>{throw Error('disk-full')}};await fail.run();assert.equal(fail.cur().pauseWhy,'save-failed');assert.equal(fail.cur().workedMs,0)
 const dup=world();dup.setBody('字'.repeat(500));await dup.run();const before=dup.cur().artifactRef.sha256;dup.advance(dup.cur().workPlan.nextAt-dup.now());await dup.run();assert.equal(dup.cur().workPlan.writtenChars,500);assert.equal(dup.cur().artifactRef.sha256,before)
 for(const mode of ['stop','role','suspend']){const w=world();w.onGenerate(()=>{if(mode==='stop')w.stop();if(mode==='role')w.role('other');if(mode==='suspend')w.gate({ok:false,why:'input-unavailable'})});await w.run();assert.notEqual(w.cur().status,'done');assert.equal(w.cur().workedMs,0,mode)}
})
test('AC06-A restart between persisted project close and activity finish restores only same revision with original completion age',async()=>{
 const w=world({project:true});await throughRevision(w);w.setBody('【状态】完成\n作品整理完毕。')
 const finish=activity.finish
 activity.finish=(id,o)=>{if(o.completionEvidence?.type==='project-complete')throw Error('simulated process exit after project close');return finish(id,o)}
 try{await w.run()}finally{activity.finish=finish}
 assert.equal(projects.load(w.dir).done.length,1);assert.notEqual(w.cur().status,'done')
 const doneAt=projects.load(w.dir).done[0].finishedAt;w.advance(300000);w.restart();w.gate({ok:false,why:'presence-unknown'});await w.run()
 assert.equal(w.cur().status,'done');assert.equal(w.cur().finishedAt,doneAt);assert.ok(returns.pending({dir:w.dir,roleId:'r',now:w.now()}))
})
