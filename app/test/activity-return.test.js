'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),a=require('../src/main/companion/activity')
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'ryza-return-'))
const {claimReply}=require('./helpers/writing-claim-reply')
function completeUnit(dir,file,at){
 const hash=s=>require('node:crypto').createHash('sha256').update(s).digest('hex')
 let clock=Math.max(1,at-3000)
 const p=a.begin({dir,kind:'write',roleId:'r',targetChars:1,supervised:true,now:clock})
 const text=fs.readFileSync(file,'utf8');a.step(p.activityId,{dir,now:clock,artifactRef:a.artifactSnapshot(file,dir),depth:'written',text:'自己的片段已保存'})
 a.noteWritten(p.activityId,{dir,now:clock,text,baseSha256:hash('')})
 for(const phase of ['draft','reread','revise','close']){
  const current=a.current(dir),previous=current.workPlan.phases.at(-1)
  if(phase!=='draft')clock=current.workPlan.nextAt
  assert.ok(a.notePhase(p.activityId,{dir,now:clock,phase,inputSha256:previous?.outputSha256||hash(''),outputSha256:current.artifactRef.sha256,
   noIssues:phase==='reread',reason:'正文表达清楚，保留当前版本',changed:false,checks:phase==='close'?['正文及阶段凭证已核对']:[]}))
 }
 clock=a.current(dir).workPlan.nextAt
 return a.finish(p.activityId,{dir,now:clock,status:'done',completionEvidence:{type:'work-unit-complete',source:'saved-phase-receipts'}})
}

test('AC06 workload estimates scale and pauses do not consume writing work; no deadline completion',()=>{
 const dir=tmp(),p=a.begin({dir,kind:'write',roleId:'r',now:1000,targetChars:1000});assert.equal(p.workPlan.expectedMs,50*60000)
 assert.equal(a.estimateWork({kind:'write',targetChars:2000}).expectedMs,100*60000);assert.equal(a.estimateWork({kind:'write'}).targetChars,1000)
 a.pause(p.activityId,{dir,now:11000});a.resume(p.activityId,{dir,now:111000});a.step(p.activityId,{dir,now:121000,text:'继续写'})
 assert.equal(a.current(dir).workedMs,20000);a.step(p.activityId,{dir,now:9000000,text:'仍在写'});assert.equal(a.current(dir).status,'running')
 const cook=a.estimateWork({kind:'cook'});assert.equal(cook.minMs,30*60000);assert.equal(cook.maxMs,60*60000);assert.equal(cook.simulated,true)
})
test('AC06 completion wakes the existing chatter path, absence/sleep defers, transport failure preserves candidate, confirmed receipt consumes once',async()=>{
 const dir=tmp(),file=path.join(dir,'own.md'),r=require('../src/main/companion/activityReturn');fs.writeFileSync(file,'窗边的光落在纸页间，这是自己的真实一段草稿。');const stat=fs.statSync(file)
 a.setFinishSink(proj=>r.raise(proj,{now:3000}));completeUnit(dir,file,3000);a.setFinishSink(null)
 let allowed=false,delivered=false,models=0,attempts=0;const c=require('../src/main/companion/chatter').createChatter({now:()=>new Date(2026,10,26,12).getTime(),free:()=>true,cfgGet:()=>({chatterVoiceOn:false}),state:()=>({}),presence:()=> 'here',
  topicMaterial:()=>{const pending=r.pending({dir,roleId:'r',now:4000});return pending?{block:pending.block,candidateId:pending.id,returnCandidate:pending}:''},eligibility:()=>({ok:allowed,why:'user-sleep'}),
  chat:async()=>{models++;return{content:'自己的片段写好了，你更喜欢哪种结尾？'}},say:async()=>{attempts++;return{displayed:delivered,reason:delivered?'delivered':'transport-failed'}},
  onDelivered:d=>r.delivered({dir,roleId:'r',candidate:d.returnCandidate,receipt:d.receipt,text:d.text,now:4000})})
 c.start();try{await c._tick();assert.equal(models,0);assert.ok(r.pending({dir,roleId:'r',now:4000}));allowed=true;await c._tick();assert.equal(attempts,1);assert.ok(r.pending({dir,roleId:'r',now:4000}));delivered=true;await c._tick();assert.equal(attempts,2);assert.equal(r.pending({dir,roleId:'r',now:4001}),null)}finally{c.stop()}
})
test('AC06 changed artifact, replacement, expiry and no-material cook never become a return',async()=>{
 const dir=tmp(),r=require('../src/main/companion/activityReturn'),p=a.begin({dir,kind:'cook',roleId:'r',now:1000});a.finish(p.activityId,{dir,now:2000,status:'done'})
 assert.equal(r.pending({dir,roleId:'r',now:3000}),null)
 const file=path.join(dir,'draft.md');fs.writeFileSync(file,'真实片段');const stat=fs.statSync(file),x=a.begin({dir,kind:'write',roleId:'r',now:4000});a.step(x.activityId,{dir,now:5000,depth:'written',artifactRef:{path:file,bytes:stat.size,mtime:stat.mtimeMs}});a.finish(x.activityId,{dir,now:6000,status:'done'})
 assert.equal(r.pending({dir,roleId:'r',now:6000+r.TTL+1}),null);fs.appendFileSync(file,'改变');assert.equal(r.pending({dir,roleId:'r',now:7000}),null)
})
test('AC06 actual runner resumes a 1000-character unit with same id; saved characters and active review must both complete',async()=>{
 const dir=tmp(),space=path.join(dir,'space');fs.mkdirSync(space);let time=new Date(2026,10,26,12).getTime(),mono=0,n=0
 const stage=new Proxy({},{get:()=>()=>{}}),runner=require('../src/main/companion/stageRunner').create({cfgGet:()=>({}),stage,roleId:()=> 'r',wsDir:()=>dir,spaceDir:()=>space,now:()=>time,monotonicNow:()=>mono,sleep:async ms=>{time+=ms;mono+=ms},pickScene:()=> 'write',
  llmCfg:()=>({baseUrl:'http://fixture',model:'fixture'}),llm:{chatStreamWriting:async a=>claimReply(a)||{content:(++n===1?'字':'文').repeat(500)},chatStreamAuto:async()=>{throw Error('own writing must not use cloud')}},spark:{release:()=>{},readGates:()=>({})},say:async()=>({displayed:true})})
 await runner.runSession();const first=a.current(dir);assert.equal(first.status,'paused');assert.equal(first.workPlan.writtenChars,500)
 time=a.current(dir).workPlan.nextAt;await runner.runSession();const next=a.current(dir);assert.equal(next.activityId,first.activityId);assert.equal(next.status,'paused');assert.equal(next.workPlan.writtenChars,1000);for(let i=0;i<6&&a.current(dir).status!=='done';i++){time=a.current(dir).workPlan.nextAt;await runner.runSession()}assert.equal(a.current(dir).status,'done');assert.equal(a.current(dir).workedMs,0);assert.equal(n,2)
})
test('AC06 cook is reachable only as an explicit project simulation with registered recipe evidence',async()=>{
 const dir=tmp(),space=path.join(dir,'space');fs.mkdirSync(space);fs.writeFileSync(path.join(space,'模拟食谱.md'),'准备：整理模拟材料\n烹饪：按食谱核对过程\n完成：检查流程记录')
 let time=new Date(2026,10,26,12).getTime(),generations=0,mono=0
 const stage=new Proxy({},{get:()=>()=>{}}),runner=require('../src/main/companion/stageRunner').create({cfgGet:()=>({talkFreeOn:true}),stage,roleId:()=> 'r',wsDir:()=>dir,spaceDir:()=>space,now:()=>time,monotonicNow:()=>mono,sleep:async ms=>{time+=ms;mono+=ms},pickScene:()=> 'cook',spark:{release:()=>{},readGates:()=>({})},llm:{chatStreamWriting:async()=>{generations++;return{content:'这是桌宠模拟流程。'+ '依据食谱检查模拟步骤并记录核对结果。'.repeat(5)}}}})
 await runner.runSession();const first=a.current(dir);assert.equal(first.status,'paused');assert.equal(first.step,'prepare');assert.equal(require('../src/main/companion/activityReturn').verified(first),false)
 time+=60000;await runner.runSession();assert.equal(a.current(dir).status,'paused');assert.equal(a.current(dir).step,'prepare')
 time+=60000;await runner.runSession();assert.notEqual(a.current(dir).status,'done');for(let i=0;i<6&&a.current(dir).status!=='done';i++){time=a.current(dir).workPlan.nextAt;await runner.runSession()}const p=a.current(dir);assert.equal(p.activityId,first.activityId);assert.equal(generations,3);assert.equal(p.status,'done');assert.equal(p.depth,'simulated');assert.equal(p.workPlan.minMs,30*60000);assert.ok(require('../src/main/companion/activityReturn').verified(p));assert.match(p.progress.text,/模拟/)
})
test('AC06 replacement is abandoned, not fake completion; restart freezes effective work; return once after actual receipt',async()=>{
 const dir=tmp();const p=a.begin({dir,kind:'write',roleId:'r',now:1000});a.reconcile({dir,bootAt:4000,now:10000});assert.equal(a.current(dir).status,'paused')
 let done=0;a.setFinishSink(()=>done++);a.begin({dir,kind:'files',roleId:'r',now:11000});assert.equal(done,0)
 const r=require('../src/main/companion/activityReturn'),e=require('../src/main/companion/expression'),file=path.join(dir,'own.md');fs.writeFileSync(file,'自己的草稿里，窗边的光落到了纸页中间。');const s=fs.statSync(file)
 const f=completeUnit(dir,file,14000);r.raise(f,{now:14000})
 assert.equal(r.pending({dir,roleId:'other',now:15000}),null);let c=r.pending({dir,roleId:'r',now:15000});assert.ok(c)
 assert.equal(r.delivered({dir,candidate:c,roleId:'r',now:15000,receipt:{displayed:false}}),false);assert.ok(r.pending({dir,roleId:'r',now:15001}))
 assert.equal(r.delivered({dir,candidate:c,roleId:'r',now:15002,receipt:{displayed:true},text:'自己的草稿刚写好。'}),true);assert.equal(r.pending({dir,roleId:'r',now:15003}),null)
 assert.equal(e.list({dir}).filter(c=>c.status==='said').length,1);a.setFinishSink(null)
})

test('superseding a completed activity drops its stale expression candidate before the next chat context',()=>{
 const dir=tmp(),other=tmp(),r=require('../src/main/companion/activityReturn'),e=require('../src/main/companion/expression')
 const file=path.join(dir,'own.md'),otherFile=path.join(other,'own.md')
 fs.writeFileSync(file,'窗边的光落在纸页间，这是自己的真实一段草稿。')
 fs.writeFileSync(otherFile,'另一处工作区的草稿也有真实内容。')
 a.setFinishSink(p=>r.raise(p,{now:p.finishedAt}))
 a.setReturnCancelSink((project,ctx)=>r.cancel({project,dir:project.workspace,now:ctx.now,why:ctx.why}))
 try{
  completeUnit(dir,file,3000)
  completeUnit(other,otherFile,3500)
  const old=r.pending({dir,roleId:'r',now:4000}),unrelated=r.pending({dir:other,roleId:'r',now:4000})
  assert.ok(old);assert.ok(unrelated)
  assert.equal(e.claim({dir,id:old.id,by:'chatter',roleId:'r',workspace:dir,genId:'in-flight',now:4500}).ok,true)
  a.begin({dir,workspace:dir,roleId:'r',kind:'files',now:5000})
  const settled=e.list({dir}).find(x=>x.id===old.id)
  assert.equal(settled.status,'dropped')
  assert.equal(settled.dropWhy,'activity-replaced')
  assert.equal(e.pendingBlock({dir,now:5000}),'', 'old completion must not leak into the general expression context')
  assert.equal(e.stillValid({dir,id:old.id,by:'chatter',roleId:'r',workspace:dir,genId:'in-flight',now:5000}).ok,false, 'a claimed stale return cannot be displayed after replacement')
  assert.ok(r.pending({dir:other,roleId:'r',now:5000}), 'a different workspace keeps its own valid return')
 }finally{a.setFinishSink(null);a.setReturnCancelSink(null)}
})

test('production companion host wires supersession into activity-return settlement',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
 assert.match(source,/activity\.setReturnCancelSink\(\(proj,meta\)\s*=>\s*\{[\s\S]*?activityReturn'\)\.cancel\(\{project:proj,dir:proj\.workspace/)
 assert.match(source,/autonomy\.create\(\{[\s\S]*?roleId:\s*\(\)\s*=>\s*curRoleId\(\)/,'autonomous activity captures the active role id')
})
