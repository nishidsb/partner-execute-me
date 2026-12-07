'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const local=require('../src/main/companion/localTalkTask'),runner=require('../src/main/companion/stageRunner'),activity=require('../src/main/companion/activity')
const evidence=row=>{if(process.env.RYZA_PRIORITY_EVIDENCE)fs.appendFileSync(process.env.RYZA_PRIORITY_EVIDENCE,JSON.stringify(row)+'\n')}
async function endpoint(t){
 let mode='ok',body='本地片段。'.repeat(100),finish='stop';const requests=[]
 const server=http.createServer(async(req,res)=>{
  let text='';for await(const chunk of req)text+=chunk
  const data=JSON.parse(text);requests.push({model:data.model,maxTokens:data.max_tokens,stream:data.stream})
  if(mode==='refused'){res.writeHead(403);res.end();return}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const content=mode==='overflow'?'字'.repeat(12001):body
  res.write('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\n')
  if(mode==='stall')return
  res.end('data: '+JSON.stringify({choices:[{delta:{},finish_reason:finish}]})+'\n\ndata: [DONE]\n\n')
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>{server.closeAllConnections();server.close()})
 return{url:'http://127.0.0.1:'+server.address().port+'/v1',requests,set:(o={})=>{mode=o.mode||'ok';body=o.body||body;finish=o.finish||'stop'}}
}
function world(ep,{free=true,gate=()=>({ok:true}),proof=async()=>({stopped:true,method:'fixture-idle'}),timeoutMs=1000,persist}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'priority-write-')),space=path.join(dir,'space');fs.mkdirSync(space)
 let clock=new Date(2026,10,26,12).getTime(),mono=0,cloud=0;const deltas=[],groundingSpecs=[],capturedMessages=[]
 const task=local.create({bus:{run:async(k,fn)=>fn(),setBackgroundStopUnknown:()=>{}},admission:gate,route:()=>({baseUrl:ep.url,model:'qwen3.5:4b'}),stopProof:proof,timeoutMs,persist})
 const deps={cfgGet:()=>({talkFreeOn:free}),localFree:()=>free,stage:new Proxy({appendText:t=>deltas.push(t)},{get:(o,k)=>o[k]||(()=>{})}),roleId:()=> 'fixture-role',wsDir:()=>dir,spaceDir:()=>space,
  now:()=>clock,monotonicNow:()=>mono,sleep:async ms=>{clock+=ms;mono+=ms},pickScene:()=> 'write',workSliceMs:500,writeTargetChars:1000,workGate:gate,
  spark:{release:()=>{},readGates:()=>({})},llm:{chatStreamWriting:async a=>{groundingSpecs.push(a.grounding||null);capturedMessages.push(a.messages);return task.run(a)},chatStreamAuto:async()=>{cloud++;throw Error('cloud trap')},chatOnce:async()=>{cloud++;throw Error('cloud trap')}},
  llmCfg:()=>{cloud++;throw Error('cloud config trap')}}
 const inst=runner.create(deps)
 return{dir,space,task,deps,inst,deltas,groundingSpecs,capturedMessages,run:()=>inst.runSession(),cur:()=>activity.current(dir),cloud:()=>cloud,advance:ms=>{clock+=ms;mono+=ms}}
}
test('priority writing uses actual loopback HTTP/SSE in both free modes; zero cloud/config calls and bounded tokens',async t=>{
 const ep=await endpoint(t)
 for(const free of [true,false]){
  const w=world(ep,{free});await w.run();assert.equal(w.cloud(),0);assert.equal(w.cur().status,'paused');assert.equal(w.cur().workPlan.writtenChars,400)
  assert.ok(w.deltas.length>0,'real streamed deltas reach the stage');assert.ok(fs.readFileSync(path.join(w.space,'小屏幕手记.md'),'utf8').includes('本地片段'))
  const req=ep.requests.at(-1);assert.equal(req.model,'qwen3.5:4b');assert.ok(req.maxTokens>=1024&&req.maxTokens<=4096)
  evidence({case:'local-writing',free,localRequests:w.task.status().requests,cloudCalls:w.cloud(),targetChars:1000,savedChars:w.cur().workPlan.writtenChars,status:w.cur().status})
 }
})
test('personal-note evidence is host sourced; old assistant prose remains continuity only',async t=>{
 const ep=await endpoint(t),w=world(ep)
 const prior='旧手记中记录：我刚才听见键盘敲击声，在空荡的房间里翻着纸页。'
 fs.writeFileSync(path.join(w.space,'小屏幕手记.md'),'## 2026-11-25 12:00\n'+prior+'\n')
 const body='今天又坐回电脑前，想把没写完的东西继续整理好。'.repeat(8)
 ep.set({body});await w.run()
 const spec=w.groundingSpecs[0]
 assert.equal(spec.mode,'personal-note')
 const bundle=require('../src/main/companion/writingProvenance').read(spec.evidence).bundle
 assert.ok(bundle.actorEvidence.some(s=>s.content.includes('当前真实活动')))
 assert.ok(!bundle.actorEvidence.some(s=>s.content.includes('键盘敲击声')),'an old generated claim cannot validate itself')
 assert.ok(!bundle.actorEvidence.some(s=>s.content.includes('空荡的房间')),'previous notebook text is not actor evidence')
 assert.ok(bundle.quotedMaterials.some(s=>s.kind==='character-work'&&s.content.includes(prior)),'continuity retains its original source type')
 assert.ok(w.capturedMessages[0][1].content.includes(prior),'the old note still informs continuity')
 assert.equal(w.deltas.join(''),body,'grounded reflection is released to the stage')
})
test('real writing stage refuses the retained hand/ink leak before any artifact or display commit',async t=>{
 const ep=await endpoint(t),w=world(ep)
 const body='现在的手腕还在小屏幕前悬着，墨迹刚落下新的段落。'
 ep.set({body})
 await w.run()
 assert.equal(ep.requests.length,1,'only the isolated loopback 4B fixture is called')
 assert.equal(w.task.status().last.reason,'unsupported-detail')
 assert.equal(w.cur()?.status,'paused','the activity remains recoverable instead of being marked done')
 assert.notEqual(w.cur()?.depth,'written')
 assert.equal(fs.existsSync(path.join(w.space,'小屏幕手记.md')),false,'unsupported output is never committed to the note')
 assert.equal(w.deltas.length,0,'unsupported text never reaches the stage display')
 assert.equal(w.cloud(),0,'no cloud fallback is used')
 const bundle=require('../src/main/companion/writingProvenance').read(w.groundingSpecs[0].evidence).bundle
 assert.ok(bundle.actorEvidence.some(s=>s.domain==='digital-operation'))
 assert.ok(!bundle.actorEvidence.some(s=>s.domain==='physical-observation'),'digital writing does not prove body posture or ink')
 evidence({case:'real-writing-stage-rejects-unsupported-gesture',activityStatus:w.cur()?.status,localRequests:ep.requests.length,cloudCalls:w.cloud(),artifactExists:false,displayedChars:w.deltas.join('').length})
})
test('priority local denial/refusal/overflow/truncation/timeout/stop unknown never save or manufacture done',async t=>{
 const ep=await endpoint(t)
 for(const mode of ['resource-busy','refused','overflow','length','content_filter','timeout','stop-unconfirmed','cancelled']){
  ep.set({mode:['timeout','stop-unconfirmed','cancelled'].includes(mode)?'stall':mode,finish:['length','content_filter'].includes(mode)?mode:'stop'})
  let saved=null,proofCalls=0
  const w=world(ep,{gate:()=>mode==='resource-busy'?{ok:false,why:mode}:{ok:true},timeoutMs:35,
   proof:async()=>({stopped:++proofCalls===1||mode!=='stop-unconfirmed',method:'fixture-idle'}),persist:{load:()=>saved,save:v=>{saved=v}}})
  const pending=w.run()
  if(mode==='cancelled')setTimeout(()=>w.task.cancel('cancelled'),15)
  await pending
  assert.equal(w.cloud(),0,mode);assert.notEqual(w.cur()?.status,'done',mode);assert.equal(fs.existsSync(path.join(w.space,'小屏幕手记.md')),false,mode)
  assert.equal(w.deltas.length,0,mode+' must not publish text from a rejected/incomplete writing request')
  if(mode==='stop-unconfirmed'){
   assert.ok(saved);assert.equal(w.task.status().quarantined,true)
   const recovered=local.create({bus:{setBackgroundStopUnknown:()=>{}},persist:{load:()=>saved}})
   assert.equal((await recovered.run({taskKind:'writing'})).reason,'stop-unconfirmed')
  }
  evidence({case:'writing-failure',mode,localRequests:w.task.status().requests,cloudCalls:w.cloud(),status:w.cur()?.status||'not-started',reason:w.task.status().last?.reason||mode,stopConfirmed:w.task.status().last?.stopConfirmed})
 }
})
test('writing deltas stay withheld until a clean stop and the final admission gate',async()=>{
 const enc=new TextEncoder(),sse=value=>'data: '+JSON.stringify(value)+'\n\n'
 async function runWith(gate,{body='这是一段尚未完成的手记。',grounding}={}){
  let finish=null
  const deltas=[]
  const task=local.create({bus:{run:async(k,fn)=>fn()},admission:gate,route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),stopProof:async()=>({stopped:true,method:'fixture-idle'}),fetchImpl:async()=>({ok:true,body:new ReadableStream({start(c){
   c.enqueue(enc.encode(sse({choices:[{delta:{content:body}}]})))
   finish=()=>{c.enqueue(enc.encode(sse({choices:[{delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n'));c.close()}
  }})})})
  const pending=task.run({taskKind:'writing',grounding,onDelta:t=>deltas.push(t)})
  for(let i=0;i<20&&!finish;i++)await new Promise(r=>setTimeout(r,0))
  assert.equal(typeof finish,'function','provider must have started')
  assert.deepEqual(deltas,[],'partial writing stays private while the provider is active')
  finish()
  return{result:await pending,deltas}
 }
 const success=await runWith(()=>({ok:true}))
 assert.equal(success.result.content,'这是一段尚未完成的手记。')
 assert.equal(success.deltas.join(''),'这是一段尚未完成的手记。','clean complete output is released once')
 const ordinary=await runWith(()=>({ok:true}),{body:'今天又坐回电脑前，想把没写完的东西继续整理好。',grounding:{mode:'personal-note',evidence:'今天是2026年11月28日凌晨。你正在电脑里写数字手记。'}})
 assert.equal(ordinary.result.content,'今天又坐回电脑前，想把没写完的东西继续整理好。')
 assert.equal(ordinary.deltas.join(''),ordinary.result.content,'ordinary reflective prose survives the fact gate')
 const fabricated=await runWith(()=>({ok:true}),{body:'凌晨两点半，键盘敲击声在空荡的房间里被放大，纸页有些发软。',grounding:{mode:'personal-note',evidence:'现在是凌晨。你正在电脑里写数字手记，没有其他经过核实的环境观察。'}})
 assert.equal(fabricated.result.content,'')
 assert.equal(fabricated.result.reason,'unsupported-detail')
 assert.deepEqual(fabricated.deltas,[],'unsupported personal details never reach the stage')
 assert.equal(fabricated.result.localTask.stopConfirmed,true,'the provider ended cleanly; only publication was refused')
 let calls=0
 const denied=await runWith(()=>++calls<4?{ok:true}:{ok:false,why:'resource-busy'})
 assert.equal(denied.result.content,'','a post-generation denial discards the draft')
 assert.deepEqual(denied.deltas,[],'a draft rejected by the final gate never reaches the stage')
 assert.equal(denied.result.localTask.discarded,true)
})
test('priority writing saves atomically; failed commit retains prior text and resumes same activity after restart',async t=>{
 const ep=await endpoint(t);ep.set({body:'字'.repeat(500)})
 const w=world(ep);await w.run();const id=w.cur().activityId,file=path.join(w.space,'小屏幕手记.md'),before=fs.readFileSync(file,'utf8')
 ep.set({body:'文'.repeat(500)});w.advance(w.cur().workPlan.nextAt-w.deps.now());w.inst.stop();activity.reconcile({dir:w.dir,bootAt:Date.now()})
 const failed=runner.create({...w.deps,workIo:{writeFile:()=>{throw Error('fixture disk failure')}}});await failed.runSession()
 assert.equal(w.cur().activityId,id);assert.equal(w.cur().pauseWhy,'save-failed');assert.equal(fs.readFileSync(file,'utf8'),before);assert.equal(w.cur().workPlan.writtenChars,500)
 failed.stop();activity.reconcile({dir:w.dir,bootAt:Date.now()});const resumed=runner.create(w.deps);await resumed.runSession()
 assert.equal(w.cur().activityId,id);assert.equal(w.cur().workPlan.writtenChars,1000);assert.notEqual(w.cur().status,'done');assert.equal(w.cloud(),0)
 evidence({case:'writing-restart',localRequests:w.task.status().requests,cloudCalls:w.cloud(),sameActivity:true,saveFailureRetained:true,savedChars:1000})
})
test('priority writing rejects non-4B and remote routes before network; generic autonomy lane cannot author prose',async()=>{
 for(const route of [{baseUrl:'https://cloud.invalid/v1',model:'qwen3.5:4b'},{baseUrl:'http://127.0.0.1:1/v1',model:'qwen3.5:27b'}]){
  let calls=0;const task=local.create({admission:()=>({ok:true}),route:()=>route,fetchImpl:async()=>{calls++}})
  assert.equal((await task.run({taskKind:'writing'})).reason,'provider-unavailable');assert.equal(calls,0)
 }
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'priority-tools-')),tools=require('../src/main/companion/autonomy').spaceToolsOf(dir,{ownedWriting:false})
 for(const name of ['space_write','space_append','write_project_note']){
  assert.ok(!tools.defs.some(d=>d.function.name===name));assert.match(await tools.exec(name,{path:'ghost.md',content:'cloud prose'}),/本地4B/)
 }
 assert.equal(fs.existsSync(path.join(dir,'ghost.md')),false)
})

test('priority actual project close and simulated cooking use loopback writing only, with no cloud calls in free-off mode',async t=>{
 const ep=await endpoint(t),projects=require('../src/main/companion/projects'),returns=require('../src/main/companion/activityReturn')
 const w=world(ep,{free:false}),state=projects.load(w.dir);state.active=projects.newProject('合成小稿',new Date(2026,10,26,12).getTime(),'writing');projects.save(w.dir,state)
 const pj=projects.create({wsDir:()=>w.dir,now:w.deps.now,verifyArtifact:(sp,rel)=>{try{return fs.statSync(path.join(sp,rel)).size>0}catch{return false}}})
 const projectRunner=runner.create({...w.deps,projects:()=>pj})
 for(const body of ['只记下纸页上的铅笔印。','纸页上留着一道铅笔印，我决定把看见的细节记下来。','开头还可以更具体。','纸页留着一道铅笔印。我重读时在那里停了一会，把开头改成眼前的细节。','【状态】完成\n这篇合成笔记已重读并校对。']){
  ep.set({body});await projectRunner.runSession()
 }
 assert.equal(w.cur().status,'done');assert.equal(w.cur().completionEvidence.type,'project-complete');assert.ok(returns.verified(w.cur()));assert.equal(w.cloud(),0);assert.equal(w.task.status().requests,5)
 evidence({case:'project-local-close',localRequests:5,cloudCalls:0,completion:'project-complete',revision:w.cur().completionEvidence.projectRevision,artifactSha256:w.cur().artifactRef.sha256})
 const cook=world(ep,{free:false});fs.writeFileSync(path.join(cook.space,'模拟食谱.md'),'准备：核对模拟材料\n烹饪：按食谱检查步骤\n完成：核对收尾')
 ep.set({body:'这只是桌宠模拟。'+'依据食谱检查当前阶段并记录核对结果。'.repeat(8)})
 const cookRunner=runner.create({...cook.deps,pickScene:()=> 'cook',workSliceMs:300000,rand:()=>.5})
 for(let i=0;i<6&&cook.cur()?.status!=='done';i++){if(cook.cur())cook.advance(Math.max(0,cook.cur().workPlan.nextAt-cook.deps.now()));await cookRunner.runSession()}
 assert.equal(cook.cur().status,'done');assert.equal(cook.cur().workedMs,0);assert.ok(cook.cur().workPlan.simulationMs>=30*60000);assert.ok(returns.verified(cook.cur()));assert.equal(cook.cloud(),0);assert.equal(cook.task.status().requests,3)
 evidence({case:'cook-local-stages',localRequests:3,cloudCalls:0,simulated:true,workedMs:cook.cur().workedMs,sampledSimulationMs:cook.cur().workPlan.sampledDurationMs,completion:'simulation-complete'})
})
