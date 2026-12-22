'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm')
const writing = require('../src/main/companion/stageWriting')
const stage = require('../src/main/companion/stageRunner')
const activity = require('../src/main/companion/activity')
const pick = require('../src/main/companion/activityPick').pick
const llm = require('../src/main/companion/llm')
const bus = require('../src/main/companion/inferBus').singleton
const MIN = 60000, start = new Date(2026,11,14,10).getTime()
const localModel = { model:'example:8b', sizeB:8, baseUrl:'http://127.0.0.1:11434/v1' }
const good = {gpuLoad:.12,foregroundGpuLoad:0,cpuLoad:.12,freeBytes:10*1024**3,ageMs:100,vramTotal:12*1024**3,vramUsed:2*1024**3}
function fixture (t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'s1-stage-')), space=path.join(dir,'her-space')
  fs.mkdirSync(space)
  const file=path.join(dir,'state','budget.json'), old=global.fetch
  const state={now:start,scope:'test',game:false,busy:false,sleep:false,declaredAway:false,models:[],resources:{...good,gpuLoad:.85},
    cfg:{stageOn:true,focusUntil:Infinity,apiBaseUrl:'https://synthetic.invalid/v1',apiModel:'fixture',apiKey:'example-only'},
    input:{available:true,humanSeq:20,humanIdleMs:3000},requests:[],modelText:'小屏幕上的合成片段。'.repeat(20),scenes:[],renders:[],releases:0,views:[],logs:[]}
  const now=()=>state.now, listeners=new Set()
  const inputSource={snapshot:()=>({...state.input}),on:(event,fn)=>{listeners.add(fn);return()=>listeners.delete(fn)}}
  const input=real=>{if(real){state.input.humanSeq++;state.input.humanIdleMs=0;state.input.humanAt=now()}else state.input.otherSeq=2
    for(const cb of listeners)cb(inputSource.snapshot())}
  bus._reset(); bus.setGameProbe(()=>state.game,{holdMs:0}); const off=bus.observeInput(inputSource)
  t.after(()=>{off();bus._reset();global.fetch=old;fs.rmSync(dir,{recursive:true,force:true})})
  global.fetch=async(url,o)=>{
    const request={url,body:JSON.parse(o.body),signal:o.signal,redirect:o.redirect}
    state.requests.push(request)
    if (state.respond) return state.respond(request)
    return sse(state.modelText)
  }
  const newBudget=()=>writing.createBudget({file,now}), budget=newBudget()
  const isAway=()=>writing.away(inputSource.snapshot(),{declaredAway:state.declaredAway,since:start})
  const allowed=()=>!bus.isGamePeriod()&&!state.sleep&&!state.busy&&state.cfg.stageOn!==false&&!state.cfg.petPaused
  const localTask = require('../src/main/companion/localTalkTask').create({bus,stageAdmission:(m,running)=>({ok:writing.localAllowed(m,state.resources,running)}),route:()=>null,admission:()=>({ok:false}),stopProof:async()=>({stopped:true}),fetchImpl:(...args)=>global.fetch(...args)})
  const writer=writing.create({budget,bus,config:()=>state.cfg,isAway,models:()=>state.models,resources:()=>state.resources,localTask:()=>localTask,stream:llm.chatStreamImpl,allowed})
  function runner (over={}) {
    return stage.create({cfgGet:()=>state.cfg,now,monotonicNow:now,rand:()=>.99,roleId:()=>state.scope,wsDir:()=>dir,spaceDir:()=>space,
      inputSource,isAway,writer,workGate:()=>({ok:allowed(),why:'game'}),userBusy:()=>state.busy,
      stage:{start(){},done(){},thinking(){},scene(s){state.scenes.push(s.kind)},appendText(s){state.renders.push(s)},fileView(f){state.views.push(f)}},
      spark:{claim:()=>({ok:true}),readGates:()=>({gameOn:bus.isGamePeriod(),sleepQuiet:state.sleep}),release(){state.releases++}},
      sleep:async ms=>{state.now+=ms},tastes:()=>[{what:'读文件',polarity:'like',reason:'喜欢整理自己的笔记'}],
      llm:{},log:s=>state.logs.push(s),writeTargetChars:1000,workSliceMs:500,
      fetchImpl:async()=>({json:async()=>({code:0,data:{list:Array.from({length:12},(_,i)=>({title:'合成标题'+i}))}})}),...over})
  }
  return {file,dir,space,state,input,inputSource,runner,writer,isAway,budget,newBudget,localTask,cur:()=>activity.current(dir),note:path.join(space,stage.NOTE_FILE)}
}
function sse (text, reason='stop') {
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:reason}]})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
function read(w){return JSON.parse(fs.readFileSync(w.file,'utf8'))}
function draft(w){return w.runner({pickScene:()=> 'write'})}
function consume(w,away=false){const scene=w.newBudget().begin();scene.charge(away);scene.finish(false);w.state.now+=45*MIN}

test('S1 ledger under restarts, shared roles, interleaved callers and at most two calls per scene', t=>{
  const w=fixture(t),s=w.state
  const a=w.budget.begin(),b=w.newBudget().begin()
  a.charge(false);assert.throws(()=>b.charge(false),/quota/)
  a.charge(false);assert.throws(()=>a.charge(false),/call-limit/)
  assert.equal(read(w).calls,2);assert.equal(w.newBudget().available(true),false)
  s.now+=45*MIN-1;assert.equal(w.newBudget().available(false),false);s.now++
  consume(w);s.scope='another';consume(w)
  assert.equal(w.newBudget().available(false),false);assert.equal(w.newBudget().available(true),true)
  for(let i=0;i<3;i++)consume(w,true)
  assert.equal(w.newBudget().available(true),false);assert.equal(read(w).present,3);assert.equal(read(w).total,6)
  assert.doesNotMatch(fs.readFileSync(w.file,'utf8'),/example-only|synthetic|another/)
  s.now+=24*60*MIN;consume(w);assert.equal(read(w).total,1);assert.equal(read(w).present,1)
})
test('S1 late failure, midnight, backward clock and damaged ledger fail closed',t=>{
  const w=fixture(t),s=w.state
  s.now=new Date(2026,11,14,23,40).getTime();const a=w.budget.begin();a.charge(false)
  s.now+=21*MIN;assert.equal(w.newBudget().available(true),false);assert.throws(()=>a.charge(false),/expired/)
  a.finish(true);s.now+=29*MIN;assert.equal(w.newBudget().available(true),false);s.now+=MIN;assert.equal(w.newBudget().available(true),true)
  s.now=start;assert.equal(w.newBudget().available(true),false)
  fs.writeFileSync(w.file,'{');assert.equal(w.newBudget().available(true),false);assert.throws(()=>w.newBudget().begin().charge(true))
})
test('S1 away needs real idle evidence or an active declaration',()=>{
  assert.equal(writing.away({available:false,humanIdleMs:9999999}),false)
  assert.equal(writing.away({available:true,humanIdleMs:null,quietMs:writing.AWAY_MS}),true)
  assert.equal(writing.away({available:true,humanIdleMs:9999999,quietMs:1000}),false)
  assert.equal(writing.away({available:true,humanIdleMs:writing.AWAY_MS-1}),false)
  assert.equal(writing.away({available:true,humanIdleMs:writing.AWAY_MS}),true)
  assert.equal(writing.away({available:true,humanIdleMs:0},{declaredAway:true,since:200}),true)
  assert.equal(writing.away({available:true,humanIdleMs:0,humanAt:201},{declaredAway:true,since:200}),false)
})
for(const mode of ['offline','video','large-local'])test('S1 stage keeps focused desktop usable with '+mode,async t=>{
  const w=fixture(t),s=w.state
  if(mode!=='offline')s.models=[localModel]
  if(mode==='large-local')s.resources=good
  await draft(w).runSession()
  assert.equal(s.requests.length,1,s.logs.join('\n'));assert.equal(w.cur().status,'paused')
  const req=s.requests[0],local=mode==='large-local'
  assert.equal(req.body.model,local?localModel.model:s.cfg.apiModel)
  assert.ok(req.body.messages.some(m=>m.content.includes('作者经历只来自冻结来源包')))
  assert.equal(fs.existsSync(w.file),!local)
  if(!local){assert.equal(req.body.max_tokens,1500);assert.equal(req.redirect,'error');assert.equal(read(w).present,1)}
  assert.ok(fs.readFileSync(w.note,'utf8').includes(s.modelText));assert.equal(w.cur().depth,'written')
  assert.deepEqual(s.renders,[s.modelText]);assert.equal(bus.status().holder,null)
})
test('S1 oversized local candidate cannot reuse the 4B resident exemption',()=>{
  assert.equal(writing.localAllowed(localModel,{...good,vramUsed:8*1024**3,resident4b:true,residentAgeMs:0}),false)
  assert.equal(writing.localAllowed({...localModel,baseUrl:'https://test.invalid'},good),false)
  assert.equal(writing.localAllowed(localModel,{...good,gpuLoad:.36}),false)
  assert.equal(writing.localAllowed(localModel,{...good,vramUsed:null}),false)
  assert.equal(writing.localAllowed(localModel,{...good,foregroundGpuLoad:null},true),false)
})
for(const fault of ['http','truncated','unsupported','bad-json'])test('S1 cloud '+fault+' never retries or publishes unverified content',async t=>{
  const w=fixture(t),s=w.state
  s.respond=()=>fault==='http'?new Response('provider-secret-marker',{status:503}):fault==='truncated'?sse('半截草稿','length'):fault==='bad-json'?new Response('data: {\n\n'):sse('我低头看着手指上那一道蓝色墨水，擦了好久才擦掉。')
  await draft(w).runSession()
  assert.equal(s.requests.length,1);assert.equal(s.renders.length,0);assert.equal(w.cur().status,'paused');assert.equal(fs.existsSync(w.note),false)
  assert.equal(w.writer.route(),null);assert.equal(read(w).total,1)
  assert.doesNotMatch(JSON.stringify([s.logs,w.cur()]),/provider-secret-marker/)
})
for(const missing of ['no-key','quota'])test('S1 '+missing+' with pending project and paused work still reads a real H1.2 source',async t=>{
  const w=fixture(t),s=w.state
  if(missing==='no-key')s.cfg.apiKey=''
  else for(let i=0;i<3;i++)consume(w)
  const p=activity.begin({dir:w.dir,roleId:s.scope,workspace:w.dir,kind:'write',supervised:true,now:s.now,nextStep:'接着旧稿写'})
  activity.finish(p.activityId,{dir:w.dir,status:'paused',why:'user-talking',now:s.now})
  const source=path.join(w.space,'合成材料.md');fs.writeFileSync(source,'合成材料中的片段，只是一次引用。');fs.utimesSync(source,new Date(s.now),new Date(s.now))
  const project={id:'p',title:'未完的合成项目',type:'writing',stageIdx:1}
  await w.runner({projects:()=>({active:()=>project})}).runSession()
  assert.equal(w.cur().kind,'files');assert.equal(w.cur().goal.outcome.status,'read');assert.equal(s.views.length,1);assert.equal(s.requests.length,0)
  assert.equal(activity.deferredWrite(w.dir,s.scope).activityId,p.activityId);assert.equal(activity.deferredWrite(w.dir,'other'),null)
  s.cfg.apiKey='example-only';s.now+=MIN;s.input.humanIdleMs=writing.AWAY_MS
  await w.runner().runSession()
  assert.equal(w.cur().activityId,p.activityId);assert.equal(w.cur().kind,'write');assert.equal(s.requests.length,1)
})
test('S1 ninth desktop activity reads files through tick without an additional quickLine request',async t=>{
  const w=fixture(t),s=w.state
  let lines=0
  fs.writeFileSync(path.join(w.space,'材料.md'),'合成的文件内容。'.repeat(20))
  const runner=w.runner({pickScene:()=>runner.status().today<8?'daze':'files', llmCfg:()=>({baseUrl:'https://fake.invalid',apiKey:'fake',model:'fake'}),
    llm:{chatOnce:async()=>{lines++;return '合成自语'}}})
  for(let i=0;i<8;i++){await runner.runSession();s.now=runner.status().nextAt+1}
  const before=lines
  runner.tick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(runner.status().today,9,s.logs.join('\n'));assert.equal(w.cur().kind,'files');assert.equal(s.views.length,1);assert.equal(lines,before)
})
test('S1 all selector branches suppress write including interests and forced light gates',()=>{
  for(const n of [0,.07,.2,.4,.55,.78,.99])for(const gate of [null,{mode:'light',kind:'write'}]){
    const p=pick({writeAvailable:false,now:start,rand:()=>n,vitalityGate:gate,materials:[],lastKinds:['bili','bili'],
      current:{kind:'write',status:'paused',nextStep:'续写',updatedAt:start},project:{title:'项目',type:'writing',stageIdx:4,artifacts:['item']},
      tastes:[{what:'写字',polarity:'like',reason:'喜欢'}],history:[{kind:'write',depth:'written',at:start}]})
    assert.ok(['daze','bili'].includes(p.kind),JSON.stringify(p))
  }
})
for(const reason of ['human','voice','game','sleep','role-switch'])test('S1 '+reason+' aborts waiting prose, releases ownership and retains the last verified checkpoint',async t=>{
  const w=fixture(t),s=w.state;s.input.humanIdleMs=writing.AWAY_MS
  const r=draft(w);let submitted
  const ready=new Promise(resolve=>{submitted=resolve})
  s.respond=req=>new Promise((resolve,reject)=>{submitted(req);req.signal.addEventListener('abort',()=>reject(req.signal.reason),{once:true})})
  const run=r.runSession(),req=await ready
  assert.equal(read(w).present,0);assert.equal(w.cur().status,'running');const id=w.cur().activityId
  w.input(false);assert.equal(req.signal.aborted,false)
  const begin=performance.now()
  if(reason==='human')w.input(true)
  if(reason==='voice')r.invalidate('user-talking')
  if(reason==='role-switch'){s.scope='other';r.invalidate()}
  if(reason==='game'){s.game=true;bus.isGamePeriod()}
  if(reason==='sleep')s.sleep=true
  await run;assert.ok(performance.now()-begin<500);assert.equal(req.signal.aborted,true)
  assert.equal(w.cur().activityId,id);assert.equal(w.cur().status,'paused');assert.equal(s.requests.length,1)
  assert.equal(s.renders.length,0);assert.equal(fs.existsSync(w.note),false);assert.equal(s.releases,1);assert.equal(r.status().running,false)
})
test('S1 approved adapter uses one shared budget across body and structured review',async t=>{
  const w=fixture(t),run=w.writer.open(w.writer.route()),args={messages:[],signal:new AbortController().signal}
  await run.write(args);await run.write({...args,jsonMode:true,maxTokens:3000})
  await assert.rejects(()=>run.write(args),/call-limit/);assert.equal(w.state.requests.length,2)
  assert.deepEqual(w.state.requests[1].body.response_format,{type:'json_object'});assert.equal(read(w).calls,2)
})
test('S1 paused and sleep controls suppress scene selection and all calls',async t=>{
  const w=fixture(t),s=w.state
  for(const reason of ['sleep','busy','game','petPaused','stageOn']){
    s.sleep=reason==='sleep';s.busy=reason==='busy';s.game=reason==='game';s.cfg.petPaused=reason==='petPaused';s.cfg.stageOn=reason!=='stageOn'
    await draft(w).runSession();assert.equal(w.cur(),null);assert.equal(s.requests.length,0)
  }
})
test('S1 initial view is visible and actual scene handler switches from standby to daze',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../src/renderer/stage/index.html'),'utf8')
  assert.doesNotMatch(html,/backdrop-filter/);assert.match(html,/class="kind on" id="k-daze"[\s\S]*在这里陪你/)
  const els={},active=new Set(),obj=id=>els[id]??={classList:{remove(){},toggle(k,v){v?active.add(id):active.delete(id)}},querySelector:key=>obj(id+key)}
  let scene
  vm.runInNewContext(html.slice(html.indexOf('    const $ ='),html.indexOf('    window.stg.onThinking')),{window:{stg:{onScene:fn=>{scene=fn}}},document:{getElementById:obj}})
  scene({kind:'write'});assert.deepEqual([...active],['k-write']);scene({kind:'daze',text:'发会儿呆'})
  assert.equal(els['k-daze.dz-text'].textContent,'发会儿呆');assert.deepEqual([...active],['k-daze'])
})

function setupProject(w) {
  const projects = require('../src/main/companion/projects')
  const p = projects.load(w.dir)
  p.active = projects.newProject('合成小稿',w.state.now,'writing')
  projects.save(w.dir,p)
  return projects.create({ wsDir:()=>w.dir, now:()=>w.state.now, verifyArtifact:(space,rel)=>fs.statSync(path.join(space,rel)).size>0 })
}
test('S1 a cloud project completes five verified phases, one charge per scene, using the away budget',async t=>{
  const w=fixture(t),s=w.state,pj=setupProject(w)
  const r=w.runner({projects:()=>pj})
  s.input.humanIdleMs=writing.AWAY_MS
  for (const [idx,text] of ['写一段有关选择的故事。','故事里的她选择回到出发处，再次核对起初的约定。','开头可以更具体。','故事里的她回到出发处，看见了那里留下的蓝色标记。她再次核对最初的约定。','【状态】完成\n这篇故事已经整理完毕。'].entries()) {
    s.modelText=text
    await r.runSession()
    assert.equal(s.requests.length,idx+1,JSON.stringify(s.logs))
    assert.equal(read(w).total,idx+1);assert.equal(read(w).present,0)
    assert.equal(s.requests.at(-1).body.max_tokens<=1500,true)
    assert.equal(w.cur().status,idx===4?'done':'paused')
    s.now+=45*MIN
  }
  assert.equal(w.cur().completionEvidence?.type,'project-complete')
  assert.equal(require('../src/main/companion/activityReturn').verified(w.cur()),true)
  assert.ok(fs.readFileSync(w.cur().artifactRef.path,'utf8').includes('蓝色标记'))
})
for (const route of ['local','cloud']) test('S1 real input preserves a verified project checkpoint during '+route+' reread',async t=>{
  const w=fixture(t),s=w.state,pj=setupProject(w),r=w.runner({projects:()=>pj})
  s.input.humanIdleMs=writing.AWAY_MS
  for (const text of ['合成项目的计划。','这一篇故事写的是从前的约定。我会重新核对之前的选择。']) {
    s.modelText=text;await r.runSession();s.now+=45*MIN
  }
  const before=w.cur(),file=before.artifactRef.path,bytes=fs.readFileSync(file),revision=pj.active().revision
  if(route==='local'){s.models=[localModel];s.resources=good}
  let release
  const posted=new Promise(resolve=>{release=resolve})
  s.respond=req=>new Promise((resolve,reject)=>{release(req);req.signal.addEventListener('abort',()=>reject(req.signal.reason),{once:true})})
  const job=r.runSession(),req=await posted
  assert.equal(bus.status().holder,route==='local'?'llm':null)
  w.input(true);assert.equal(req.signal.aborted,true);await job
  assert.equal(w.cur().status,'paused');assert.equal(w.cur().activityId,before.activityId)
  assert.deepEqual(fs.readFileSync(file),bytes);assert.equal(w.cur().artifactRef.sha256,before.artifactRef.sha256)
  assert.equal(pj.active().revision,revision);assert.equal(bus.status().holder,null);assert.equal(bus.status().waiting.length,0)
  assert.equal(s.releases,3);assert.equal(w.localTask.status().active,null);assert.equal(read(w).total,route==='local'?2:3)
})
test('S1 an unwritable ledger cannot keep selecting a failed writing route',t=>{
  const w=fixture(t)
  fs.writeFileSync(path.dirname(w.file),'not a directory')
  assert.equal(w.writer.route(),null)
  assert.throws(()=>w.budget.begin().charge(false));assert.equal(w.state.requests.length,0)
})
test('S1 return while probing retires the tick before it can claim a new activity',async t=>{
  const w=fixture(t),s=w.state
  let ready,probe
  const r=w.runner({refreshLocal:signal=>new Promise(resolve=>{ready=resolve;probe=signal;signal.addEventListener('abort',resolve)}),pickScene:()=> 'write'})
  s.now+=MIN;r.tick();assert.ok(probe)
  w.input(true);assert.equal(probe.aborted,true);ready();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(s.releases,1);assert.equal(s.requests.length,0);assert.equal(w.cur(),null)
})

for(const revise of [false,true])test('S1 cloud review resumes across scene caps without charging for duplicate windows, revise='+revise,async t=>{
  const w=fixture(t),s=w.state,{claimReply}=require('./helpers/writing-claim-reply')
  s.input.humanIdleMs=writing.AWAY_MS
  const original='最初'+'文'.repeat(2098),changed='随后'+'文'.repeat(2098)
  const seen=[],calls=[]
  s.respond=({body})=>{
    const review=claimReply(body,{issueQuote:revise?'最初':''})
    if(review){
      const units=JSON.parse(body.messages[1].content).units
      seen.push(units.map(u=>u.id).join(','));return sse(review.content)
    }
    return sse(body.messages[0].content.includes('修改完整正文')?changed:original)
  }
  const step=async()=>{
    const prev=s.requests.length
    await draft(w).runSession()
    calls.push(s.requests.length-prev)
    s.now=Math.max(s.now+45*MIN,Number(w.cur().workPlan.nextAt)||0)
    assert.ok(calls.at(-1)<=2)
  }
  await step();assert.equal(w.cur().step,'draft')
  await step();assert.equal(w.cur().step,'draft');assert.equal(w.cur().workPlan.claimProgress.receipts.length,2)
  await step();assert.equal(w.cur().step,'reread',JSON.stringify(s.logs));assert.equal(w.cur().workPlan.claimReview.receipts.length,3)
  await step()
  if(revise){
    assert.equal(w.cur().step,'reread');assert.equal(w.cur().workPlan.claimProgress.receipts.length,1)
    assert.ok(fs.readFileSync(w.note,'utf8').includes(original));await step()
  }
  assert.equal(w.cur().step,'revise',JSON.stringify(s.logs));assert.equal(w.cur().workPlan.claimProgress,null)
  assert.ok(fs.readFileSync(w.note,'utf8').includes(revise?changed:original))
  await step();await step();assert.equal(w.cur().status,'done');assert.equal(require('../src/main/companion/activityReturn').verified(w.cur()),true)
  assert.deepEqual(calls,revise?[1,2,1,2,2,0,0]:[1,2,1,0,0,0])
  assert.equal(new Set(seen.slice(0,3)).size,3);if(revise)assert.deepEqual(seen.slice(3),seen.slice(0,3))
})


test('S1 a single-instance restart can discard a pre-rename temp without refunding a committed charge',t=>{
  const w=fixture(t)
  consume(w);consume(w);consume(w)
  const before=fs.readFileSync(w.file)
  fs.writeFileSync(w.file+'.tmp','interrupted')
  assert.equal(w.newBudget().available(true),false)
  const next=writing.createBudget({file:w.file,now:()=>w.state.now,exclusiveOwner:true})
  assert.equal(next.available(false),false);assert.equal(next.available(true),true)
  assert.deepEqual(fs.readFileSync(w.file),before)
})
test('S1 deferred draft survives ledger rotation and a newer withdrawal wins',async t=>{
  const w=fixture(t),s=w.state
  await draft(w).runSession()
  const p=w.cur(),f=activity.ledgerFile(w.dir)
  fs.renameSync(f,path.join(path.dirname(f),'ledger.old-2026-12-14.jsonl'))
  await w.runner({pickScene:()=> 'daze'}).runSession()
  assert.equal(activity.deferredWrite(w.dir,s.scope).activityId,p.activityId)
  fs.appendFileSync(f,JSON.stringify({...p,status:'abandoned'})+'\n')
  assert.equal(activity.deferredWrite(w.dir,s.scope),null)
})


// Exercise the production closures, not a second copy of the host policy.
function startHost (w, over = {}) {
  const s=w.state, src=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
  const code=src.slice(src.indexOf('let stageInst = null'),src.indexOf('/* ---------------- 0.93.0（JR 任务书）'))
  const calls={probes:0,gpu:0,voice:0,claims:0,network:0}, counters={}
  const stageView={start(){},done(){},thinking(){},scene(x){s.scenes.push(x.kind)},appendText(x){s.renders.push(x)},fileView(x){s.views.push(x)},line(){}}
  const spark=require('../src/main/companion/sparkBus').createSparkBus()
  spark.registerGate('gameOn',()=>bus.isGamePeriod())
  const modules={
    './stageRunner':{create(deps){
      const runner=stage.create({...deps,now:()=>s.now,monotonicNow:()=>s.now,rand:()=>.99,workSliceMs:500,
        sleep:async ms=>{s.now+=ms},fetchImpl:async()=>{calls.network++;return{json:async()=>({code:0,data:{list:[{title:'合成内容'}]}})}},...over})
      counters.runner=runner
      return {...runner,start(){calls.claims++}}
    }},
    './stageWriting':writing,'./inferBus':{singleton:bus},'node:path':path,
    electron:{app:{getPath(name){assert.equal(name,'userData');return w.dir},hasSingleInstanceLock:()=>true}}
  }
  const env={path,stage:stageView,activity,llm,spark,inputSource:{singleton:w.inputSource},curWsDir:w.dir,
    ...require('../src/shared/model-endpoint'),
    cfg:()=>s.cfg,chatBusy:()=>s.busy,sleepQuietNow:()=>s.sleep,talkFreeNow:()=>false,userAwakeNow:()=>true,
    character:{get:()=>({id:s.scope})},getPresence:()=>({get:()=>({since:start,declaredAway:s.declaredAway})}),
    getRoleAway:()=>({active:()=>false}),activeExpressionGate:()=>({ok:false,why:'focused'}),expression:{raise(){}},
    selfMod:{getTastes:()=>[],promptBlock:()=>''},writeMemoBlock:()=>'',writeMemoSources:()=>({sources:[]}),
    getGoals:()=>null,getProjects:()=>s.project,getNeeds:()=>require('../src/main/companion/needs').create({wsDir:()=>w.dir}),log:text=>s.logs.push(text),sayNarration:async()=>{calls.voice++},
    getLocalTalkTask:()=>w.localTask,talkResources:{status:()=>s.resources,refresh:async()=>{calls.gpu++}},
    localLlm:{writingModels:()=>s.cfg.localLlmOn?s.models:[],probe:async()=>{calls.probes++;return s.cfg.localLlmOn&&!!s.models.length}},
    require:n=>{assert.ok(modules[n],n);return modules[n]}}
  vm.runInNewContext(code+'\nstartStage()',env)
  return {runner:counters.runner,calls,spark,ledger:path.join(w.dir,'state','stage-writing-budget.json')}
}

test('T2 production stage permits quota-bound cloud writing during a game with no local probes',async t=>{
  const w=fixture(t),s=w.state
  s.game=true;s.project=setupProject(w);s.modelText='写一段关于新选择的合成故事。'
  const host=startHost(w)
  s.now+=MIN;host.runner.tick()
  for(let i=0;i<50&&host.spark.status().claims.length;i++)await new Promise(resolve=>setImmediate(resolve))
  assert.equal(host.calls.probes,0);assert.equal(host.calls.gpu,0)
  assert.equal(s.requests.length,1,s.logs.join('\n'))
  assert.equal(s.requests[0].body.model,s.cfg.apiModel)
  assert.equal(fs.existsSync(host.ledger),true)
  assert.equal(host.spark.status().claims.length,0)
})

test('T2 entering game preserves an in-flight budgeted cloud stage and its verified commit',async t=>{
  const w=fixture(t),s=w.state
  s.project=setupProject(w);s.modelText='写一段关于新选择的合成故事。'
  let release,started
  const ready=new Promise(resolve=>{started=resolve})
  s.respond=()=>new Promise(resolve=>{release=()=>resolve(sse(s.modelText));started()})
  const host=startHost(w),run=host.runner.runSession()
  await ready
  s.game=true;bus.isGamePeriod();host.runner.yieldLocal('game')
  assert.equal(s.requests[0].signal.aborted,false)
  assert.equal(host.runner.status().running,true)
  release();await run
  assert.notEqual(w.cur().pauseWhy,'game')
  assert.equal(s.requests.length,1)
  assert.equal(JSON.parse(fs.readFileSync(host.ledger)).total,1)
  assert.equal(host.spark.status().claims.length,0)
})
for(const mode of ['offline','video','disabled','local']) test('S1 production startStage and first tick route '+mode,async t=>{
  const w=fixture(t),s=w.state
  s.cfg.localLlmOn=mode!=='disabled';s.models=mode==='offline'?[]:[localModel]
  if(mode==='local')s.resources=good
  s.project=setupProject(w);s.modelText='写一段关于新选择的合成故事。'
  const host=startHost(w)
  host.runner.tick();assert.equal(host.calls.probes,0)
  s.now+=MIN;host.runner.tick()
  for(let i=0;i<50&&!s.releases&&host.spark.status().claims.length;i++)await new Promise(resolve=>setImmediate(resolve))
  assert.equal(host.calls.probes,1);assert.equal(host.calls.gpu,Number(['video','local'].includes(mode)))
  assert.equal(s.requests.length,1,s.logs.join('\n'));assert.equal(w.cur().kind,'write')
  assert.equal(s.requests[0].body.model,mode==='local'?localModel.model:s.cfg.apiModel)
  assert.equal(fs.existsSync(host.ledger),mode!=='local');assert.equal(host.spark.status().claims.length,0)
})


for(const away of [true,false])for(const point of ['quickLine','say','voice'])test('S1 real input releases Bili '+point+' claim, away='+away,async t=>{
  const w=fixture(t),s=w.state
  if(away)s.input.humanIdleMs=writing.AWAY_MS
  let reached,resolveLate,activeSignal
  const ready=new Promise(r=>{reached=r}),late=new Promise(r=>{resolveLate=r})
  const r=startHost(w,{pickScene:()=> 'bili',expressionGate:()=>({ok:true}),
    llm:{chatOnce:async({signal})=>{
      if(point!=='quickLine')return '这个标题挺特别。'
      activeSignal=signal;reached()
      return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    }},say:()=>{if(point==='say'){reached();return late}return {displayed:true,speech:true,seq:8}},
    waitVoiceDone:()=>{reached();return late}})
  assert.ok(r.spark.claim('stage','normal').ok)
  const run=r.runner.runSession();await ready
  assert.equal(r.calls.network,1);assert.equal(r.spark.status().claims.length,1)
  w.input(false);assert.equal(r.runner.status().running,true)
  w.input(true);if(activeSignal)assert.equal(activeSignal.aborted,true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(r.spark.status().claims.length,0);assert.equal(w.cur().status,'paused')
  assert.equal(w.cur().pauseWhy,'human-return');resolveLate({displayed:true});await run
  assert.equal(fs.existsSync(r.ledger),false);assert.equal(w.cur().status,'paused')
})

test('S1 after a torn or altered review checkpoint the next session can read, never regenerate or overwrite',async t=>{
  const w=fixture(t),s=w.state,{claimReply}=require('./helpers/writing-claim-reply')
  s.input.humanIdleMs=writing.AWAY_MS
  const body='开篇'+'文'.repeat(2098)
  s.respond=({body:request})=>sse(claimReply(request)?.content||body)
  for(let i=0;i<2;i++){
    await draft(w).runSession();s.now=Math.max(s.now+45*MIN,Number(w.cur().workPlan.nextAt)||0)
  }
  const p=w.cur(),bytes=fs.readFileSync(w.note)
  assert.equal(p.workPlan.claimProgress?.receipts?.length,2,JSON.stringify(s.logs))
  p.workPlan.claimProgress.receipts[0].receiptSha256='bad'
  fs.writeFileSync(activity.currentFile(w.dir),JSON.stringify(p))
  await draft(w).runSession()
  assert.equal(w.cur().pauseWhy,'review-checkpoint-invalid')
  const file=path.join(w.space,'当前材料.md');fs.writeFileSync(file,'当前合成材料。');fs.utimesSync(file,new Date(s.now),new Date(s.now))
  await w.runner().runSession()
  assert.equal(w.cur().kind,'files',JSON.stringify(s.logs));assert.equal(w.cur().goal.outcome.status,'read')
  assert.deepEqual(fs.readFileSync(w.note),bytes);assert.equal(s.requests.length,3)
})

for (const patch of [{id:{}},{id:'not-a-uuid'},{retryAt:start-1},{retryAt:start+30*MIN},{total:1,present:2},{calls:3}]) {
  test('S1 corrupt budget stays untouched and blocks the API '+JSON.stringify(patch),t=>{
    const w=fixture(t);consume(w)
    const damaged=JSON.stringify({...read(w),...patch})
    fs.writeFileSync(w.file,damaged)
    const fresh=w.newBudget()
    assert.equal(fresh.available(true),false)
    assert.equal(w.writer.route(),null)
    assert.throws(()=>fresh.begin().charge(false),/invalid-writing-budget/)
    assert.equal(fs.readFileSync(w.file,'utf8'),damaged)
    assert.equal(w.state.requests.length,0)
  })
}
for (const kind of ['same','role','workspace','missing-role']) test('S1 checks paused writing scope before selection and request '+kind,async t=>{
  const w=fixture(t),s=w.state
  const p=activity.begin({dir:w.dir,roleId:kind==='role'?'other':kind==='missing-role'?'':s.scope,
    workspace:kind==='workspace'?path.join(w.dir,'other'):w.dir,kind:'write',supervised:true,now:s.now,
    nextStep:'检查旧稿归属',goal:{type:'work-unit'}})
  activity.finish(p.activityId,{dir:w.dir,status:'paused',why:'user-talking',now:s.now})
  const original=w.cur()
  await w.runner().runSession()
  assert.equal(s.releases,1);assert.equal(w.cur().activityId,p.activityId)
  assert.equal(s.requests.length,kind==='same'?1:0)
  assert.equal(fs.existsSync(w.note),kind==='same')
  if(kind!=='same')assert.deepEqual(w.cur(),original)
})
test('S1 a changed owner on the same running id cannot receive a late reply or finish',async t=>{
  const w=fixture(t),s=w.state
  let other
  s.respond=()=>{
    other={...w.cur(),roleId:'new-owner'}
    fs.writeFileSync(path.join(w.dir,'pc','activity','current.json'),JSON.stringify(other))
    return sse(s.modelText)
  }
  await draft(w).runSession()
  assert.equal(s.requests.length,1);assert.deepEqual(w.cur(),other)
  assert.equal(s.releases,1);assert.deepEqual(s.renders,[]);assert.equal(fs.existsSync(w.note),false)
})
