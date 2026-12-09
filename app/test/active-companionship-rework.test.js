'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const chatter=require('../src/main/companion/chatter'),{createRhythm}=require('../src/main/companion/rhythm')
function fixture(patch={}){
  let clock=new Date(2026,10,22,12).getTime(),calls=0
  const notes=[],delivered=[]
  const c=chatter.createChatter({topicMaterial:()=>({block:'受控已保存的自身草稿记录',category:'own-work'}),now:()=>clock,cfgGet:()=>({chatterVoiceOn:true,chatterVoiceDailyMax:1,chatterDailyMax:1,...patch.cfg}),free:()=>true,presence:()=>patch.where||'here',state:()=>({lastTalkAt:0}),persona:()=>'',chat:async()=>{calls++;return{content:'这一段自己的小事，先留在这里。'}},say:async(t,o)=>{delivered.push(o);return patch.result||{displayed:true,outcome:'displayed',seq:calls}},note:t=>notes.push(t),recentVoices:()=>'',rhythm:{askFree:()=>({ok:true}),note:()=>{},status:()=>({nextInMs:0})},...patch.deps})
  return{c,notes,delivered,calls:()=>calls,advance:()=>{clock+=300000},set:t=>{clock=t}}
}
test('AC02 local voice ignores legacy daily caps through more than 12/15 delivered rounds and next day',async()=>{
  const f=fixture();f.c.start()
  try{for(let i=0;i<18;i++){await f.c._tick();f.advance()}f.set(new Date(2026,10,23,12).getTime());await f.c._tick();assert.equal(f.delivered.length,19);assert.ok(f.delivered.every(x=>x.speech===true))}finally{f.c.stop()}
})
test('AC05 failed/suppressed exit never becomes narration or delivered count',async()=>{
  const f=fixture({result:{suppressed:true,displayed:false,reason:'transport-failed'}});f.c.start()
  try{await f.c._tick();assert.equal(f.notes.length,0)}finally{f.c.stop()}
})
test('AC05 a real generated result becoming stale has both metadata phases and no delivered ledger',async()=>{
  let scene='first';const events=[]
  const f=fixture({deps:{sceneKey:()=>scene,audit:e=>events.push(e),chat:async()=>{scene='second';return{content:'自己的草稿接到下一页。'}}}})
  f.c.start();try{await f.c._tick();assert.equal(f.notes.length,0);assert.ok(events.some(e=>e.phase==='generated'));assert.ok(events.some(e=>e.phase==='suppressed'&&e.reason==='stale'))}finally{f.c.stop()}
})
for(const [hour,minute]of [[20,0],[22,30],[23,30],[0,30],[1,45]])test('AC04 awake local expression not clock muted '+hour+':'+minute,async()=>{
  const f=fixture();f.set(new Date(2026,10,22,hour,minute).getTime());f.c.start()
  try{await f.c._tick();assert.equal(f.calls(),1)}finally{f.c.stop()}
})
test('AC04 rhythm free mode awake evidence overrides character schedule, not explicit pause',()=>{
  const r=createRhythm({now:()=>new Date(2026,10,22,1,45).getTime(),awake:()=>true,cfgGet:()=>({})})
  assert.equal(r.askFree('talk').ok,true);r.setPaused(true);assert.equal(r.askFree('talk').ok,false)
})
test('AC03 actual desktop selector allows fresh-input material for browser/editor/game',()=>{
  for(const name of ['chrome','code','starrail']){
    let clock=1000000
    const cfg={watchEnabled:true,desktopAwarenessOn:true,desktopAwarenessVisual:false,desktopAwarenessGameCpuTrial:true}
    const a=require('../src/main/companion/desktopAwareness').create({cfgGet:()=>cfg,now:()=>clock,role:()=>'test-role'})
    const sample=()=>a.sample({at:clock,fg:{name,hwnd:'1',pid:5},input:{available:true,humanIdleMs:1}})
    sample();clock+=1000;sample();clock+=1000;sample()
    assert.notEqual(a.block({roleId:'test-role',proactive:true}),'' ,name)
  }
})
test('AC01 native pump must not block solely inside GetMessage timer dispatch',()=>{
  const cpp=fs.readFileSync(path.join(__dirname,'../src/main/resources/input-source-win.cpp'),'utf8')
  assert.match(cpp,/MsgWaitForMultipleObjectsEx/);assert.doesNotMatch(cpp,/while\s*\(GetMessageW/)
})
test('AC01 failure taxonomy preserves native/worker/consumer diagnostics without coordinates',()=>{
  const {failureOf}=require('../src/main/inputSource')
  const kinds=['lease-expired','pump-stalled','publisher-stalled','emergency-detach','requested-stop','event-stale','hotkey-install-failed','hook-install-failed','pump-wait-failed']
  for(let code=1;code<=9;code++){
    const r=failureOf({reasonCode:code,at:1000,workerReadAt:1010,workerSentAt:1020,finalPumpAgeMs:296,finalEventAgeMs:16,finalLeaseAgeMs:40,finalPublishAgeMs:70,nativeError:5,x:88,keys:'PRIVATE'},1040)
    assert.equal(r.kind,kinds[code-1]);assert.equal(r.nativeToWorkerMs,10);assert.equal(r.workerQueueMs,10);assert.equal(r.consumeLagMs,20);assert.equal(r.pumpAgeMs,296);assert.equal(r.eventAgeMs,16)
    assert.ok(!JSON.stringify(r).includes('PRIVATE'));assert.ok(!Object.hasOwn(r,'x'))
  }
})
test('AC01 actual native deterministic fault harness preserves 250ms and installs no hooks',()=>{
  if(process.platform!=='win32')return
  const value=JSON.parse(require('node:child_process').execFileSync(path.join(__dirname,'../src/main/resources/input-source-win.exe'),['--self-test'],{encoding:'utf8',windowsHide:true}))
  assert.equal(value.selfTest,true);assert.equal(value.thresholdMs,250);assert.equal(value.hooksInstalled,false)
})
test('AC01 hook installation failure before ready retains its own reason and error',()=>{
  const s=require('../src/main/inputSource').create({now:()=>1000,mono:()=>1000})
  assert.equal(s.accept({type:'unavailable',instanceId:'startup-worker',at:1000,reasonCode:8,nativeError:5}),true)
  assert.equal(s.snapshot().available,false);assert.equal(s.snapshot().health.failure.kind,'hook-install-failed');assert.equal(s.snapshot().health.failure.nativeError,5)
})
test('AC02 persisted high counts and future nextAt cannot become a local quota after restart',()=>{
  const t=new Date(2026,10,22,12).getTime(),dt=new Date(t),dayKey=dt.getFullYear()+'-'+(dt.getMonth()+1)+'-'+dt.getDate()
  const r=createRhythm({now:()=>t,awake:()=>true,persist:{load:()=>({dayKey,dayCount:9999,stamps:Array(1000).fill(t-1000),nextAt:t+86400000,lastAt:t-300000})},cfgGet:()=>({proactivePerHour:1,talkFreeMinGapSec:20})})
  assert.equal(r.askFree('talk').ok,true);assert.equal(r.status().todayCount,9999)
})
test('AC02 voice off remains off; no generated thought is counted as delivered',async()=>{
  const f=fixture({cfg:{chatterVoiceOn:false}});f.c.start()
  try{await f.c._tick();assert.equal(f.delivered[0].speech,false);assert.equal(f.notes.length,1);assert.equal(f.c.status().count,1)}finally{f.c.stop()}
})
test('AC03 game uses already-generated own material without a new model call, then respects busy gate',async()=>{
  let busy=false,modelCalls=0
  const f=fixture({where:'gaming',deps:{chat:async()=>{modelCalls++;return{content:'[沉默]'}},prepared:()=>({silent:false,lines:['自己的草稿留在这一页。'],candidateId:'own:1',traceId:'own:1'}),eligibility:()=>({ok:!busy,why:busy?'busy':'free'})}})
  f.c.start()
  try{await f.c._tick();assert.equal(modelCalls,0);assert.equal(f.notes.length,1);busy=true;await f.c._tick();assert.equal(f.notes.length,1);assert.equal(f.c.status().lastSkip,'busy')}finally{f.c.stop()}
})
test('AC03/04 one gate separates fresh input, user sleep, focus, game opt-in and resource load',()=>{
  const {expressionGate,resourceGate}=require('../src/main/companion/activeCompanionship'),input={available:true,humanIdleMs:30000}
  for(const [o,why]of [[{sleeping:true},'user-sleep'],[{locked:true},'presence-unknown'],[{input:{available:false}},'presence-unknown'],[{busy:true},'busy'],[{focused:true},'focused'],[{paused:true},'paused'],[{hush:true},'explicit-quiet'],[{game:true,gameOptIn:false},'focused']])assert.equal(expressionGate({input,...o}).why,why)
  assert.equal(expressionGate({input,game:true,gameOptIn:true}).ok,true)
  const ready={expression:{ok:true},cpuLoad:0.2,gpuLoad:0.1,freeBytes:8*1024**3,ageMs:0}
  assert.equal(resourceGate(ready).ok,true)
  assert.equal(resourceGate({...ready,freeBytes:2*1024**3,resident4b:true}).ok,true,'resident reuse does not reserve model weights a second time')
  assert.equal(resourceGate({...ready,freeBytes:2*1024**3,resident4b:false}).ok,false,'cold loading still needs weight headroom')
  for(const o of [{game:true},{cpuLoad:.9},{gpuLoad:.8},{freeBytes:500},{ageMs:60000}])assert.equal(resourceGate({...ready,...o}).why,'resource-busy')
})
test('AC02 real request protocol remains in shared strict bus until native done; game change discards then restores',async()=>{
  const {create}=require('../src/main/companion/localTalkTask'),bus=require('../src/main/companion/inferBus').createInferBus()
  let allowed=true,controller,fetches=0
  const task=create({bus,admission:()=>({ok:allowed,why:allowed?'free':'resource-busy'}),route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{fetches++;return{ok:true,body:new ReadableStream({start(c){controller=c}})}}})
  const first=task.run({messages:[]});await new Promise(r=>setTimeout(r,10));assert.equal(bus.status().computeActive,1)
  allowed=false;await new Promise(r=>setTimeout(r,270))
  assert.equal(task.status().active.cancelled,true);assert.equal(bus.status().computeActive,1,'no release on client-side cancellation')
  controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"一句"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));controller.close()
  const r=await first;assert.equal(r.content,'');assert.equal(r.localTask.stopConfirmed,true);assert.equal(r.localTask.discarded,true);assert.equal(bus.status().computeActive,0)
  await task.run({messages:[]});assert.equal(fetches,1,'game admits no new request')
  allowed=true;const next=task.run({messages:[]});await new Promise(r=>setTimeout(r,10))
  controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"[沉默]"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));controller.close()
  assert.equal((await next).content,'[沉默]');assert.equal(fetches,2);bus.stop()
})
test('AC02 failed transport has no fake stop proof; actual model absence clears quarantine without killing services',async()=>{
  const bus=require('../src/main/companion/inferBus').createInferBus()
  let absence=false,postCalls=0
  const task=require('../src/main/companion/localTalkTask').create({bus,admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),fetchImpl:async(url,o)=>{if(o?.method==='POST'){postCalls++;throw Error('transport')}return{json:async()=>({models:absence?[]:[{name:'qwen3.5:4b'}]})}}})
  const r=await task.run({messages:[]});assert.equal(r.localTask.stopConfirmed,false);assert.equal(task.status().quarantined,true);assert.equal(bus.status().backgroundStopUnknown,true)
  await task.run({messages:[]});assert.equal(postCalls,1)
  assert.equal(await task.verifyStopped(),false);absence=true;assert.equal(await task.verifyStopped(),true);assert.equal(bus.status().backgroundStopUnknown,false);bus.stop()
})
test('AC02 cloud addresses never receive a local free request',async()=>{
  let calls=0
  const task=require('../src/main/companion/localTalkTask').create({bus:{},admission:()=>({ok:true}),route:()=>({baseUrl:'https://not-local.example/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{calls++}})
  assert.equal((await task.run({})).reason,'provider-unavailable');assert.equal(calls,0)
})
test('AC02 the proven local OpenAI recipe stays bounded and accepts an explicit SSE terminal',async()=>{
  const bus=require('../src/main/companion/inferBus').createInferBus();let sent
  const task=require('../src/main/companion/localTalkTask').create({bus,admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),fetchImpl:async(url,o)=>{
    sent={url,body:JSON.parse(o.body)}
    return{ok:true,body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"[沉默]"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));c.close()}})}
  }})
  try{const r=await task.run({messages:[]});assert.equal(r.content,'[沉默]');assert.equal(r.localTask.stopConfirmed,true);assert.equal(sent.url,'http://127.0.0.1:11434/v1/chat/completions');assert.equal(sent.body.reasoning_effort,'none');assert.equal(sent.body.think,false);assert.equal(sent.body.max_tokens,400)}finally{bus.stop()}
})
test('AC02 native stop proof requires two idle snapshots and an unchanged runner identity',async()=>{
  const create=require('../src/main/companion/localRunnerProof').create
  let busy=true,identity='one',calls=0
  const proof=create({pause:async()=>{},discover:async()=>({root:1,identity,ports:[55531]}),fetchImpl:async url=>({ok:true,json:async()=>url.endsWith('/api/ps')?{models:[{name:'qwen3.5:4b'}]}:[{id:0,is_processing:busy,id_task:7}]})})
  assert.equal((await proof({url:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'})).stopped,false)
  busy=false;assert.equal((await proof({url:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'})).method,'native-slots-idle')
  const drift=create({pause:async()=>{},discover:async()=>({root:1,identity:String(++calls),ports:[55531]}),fetchImpl:async()=>({ok:true,json:async()=>[{id:0,is_processing:false}]})})
  assert.equal((await drift({url:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'})).stopped,false)
})
test('AC02 real abort retains the bus until backend proof, discards output, and permits later recovery',async()=>{
  const bus=require('../src/main/companion/inferBus').createInferBus();let resolveStop,checks=0,started=false
  const task=require('../src/main/companion/localTalkTask').create({bus,admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),stopProof:async()=>++checks===1?{stopped:true,method:'native-slots-idle'}:new Promise(r=>{resolveStop=r}),fetchImpl:async(url,o)=>new Promise((r,j)=>{started=true;o.signal.addEventListener('abort',()=>j(Error('aborted')),{once:true})})})
  try{
    const p=task.run({messages:[]});while(!started)await new Promise(r=>setTimeout(r,1));task.cancel('resource-busy');await new Promise(r=>setTimeout(r,5))
    assert.equal(bus.status().computeActive,1);assert.equal(task.status().active.cancelled,true)
    resolveStop({stopped:true,method:'native-slots-idle'});const r=await p
    assert.equal(r.content,'');assert.equal(r.localTask.stopConfirmed,true);assert.equal(r.localTask.reason,'resource-busy');assert.equal(task.status().quarantined,false);assert.equal(bus.status().computeActive,0)
  }finally{bus.stop()}
})
test('AC02 request ownership is persisted before HTTP so a process exit cannot lose unknown-stop state',async()=>{
  let saved=null,atFetch=null
  const bus=require('../src/main/companion/inferBus').createInferBus()
  const task=require('../src/main/companion/localTalkTask').create({bus,admission:()=>({ok:true}),persist:{save:v=>{saved=v}},route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{
    atFetch=saved;return{ok:true,body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));c.close()}})}
  }})
  try{await task.run({messages:[]});assert.equal(atFetch.model,'qwen3.5:4b');assert.ok(atFetch.traceId);assert.equal(saved,null)}finally{bus.stop()}
})
test('AC05 actual bridge distinguishes display, voice request, playback, failure and role-bound receipts',async()=>{
  const bridge=require('../src/main/petBridge')
  let context='role-a',cmd
  bridge.setContinuity({userSleepActive:()=>false,outputContext:()=>context})
  bridge.attach({bcast:(ch,data)=>{if(ch==='pet:cmd'){cmd=data;queueMicrotask(()=>bridge.deliveryAck({...data,phase:'displayed',reason:'delivered'}))}}})
  try{
    const r=await bridge.invoke('pet_say',{script:'受控自己的事项。',speech:false,awaitDisplay:true,source:'diagnostic',traceId:'controlled:display'})
    assert.equal(r.displayed,true);assert.equal(bridge.deliveryAck({...cmd,deliveryKey:'wrong',phase:'playback-started'}),false)
    assert.equal(bridge.deliveryAck({...cmd,phase:'speech-requested'}),true)
    assert.equal(bridge.deliveryStatus(r.seq).playbackStarted,false)
    bridge.deliveryAck({...cmd,phase:'failed',reason:'tts-failed'});assert.equal(bridge.deliveryStatus(r.seq).playbackStarted,false)
    assert.equal(bridge.deliveryAck({...cmd,phase:'playback-started'}),false);assert.equal(bridge.deliveryStatus(r.seq).playbackStarted,false)
    const audible=await bridge.invoke('pet_say',{script:'本句确实申请了语音。',speech:true,awaitDisplay:true,source:'diagnostic',traceId:'controlled:voice'})
    assert.equal(bridge.deliveryAck({...cmd,phase:'playback-started'}),true);assert.equal(bridge.deliveryStatus(audible.seq).playbackStarted,true)
    context='role-b';assert.equal(bridge.deliveryAck({...cmd,phase:'playback-finished'}),false)
  }finally{bridge.voiceDone({seq:bridge.voiceStats().lastSpeakSeq,reason:'ended'});bridge.attach({});bridge.setContinuity(null)}
})
test('AC05 voice disabled/failed before first painted frame still settles visible text as delivered',async()=>{
  const bridge=require('../src/main/petBridge')
  bridge.setContinuity({userSleepActive:()=>false,outputContext:()=>'voice-off-role'})
  bridge.attach({bcast:(ch,cmd)=>{if(ch==='pet:cmd')queueMicrotask(()=>{bridge.deliveryAck({...cmd,phase:'failed',reason:'voice-off'});bridge.deliveryAck({...cmd,phase:'displayed',reason:'delivered'})})}})
  try{const r=await bridge.invoke('pet_say',{script:'只显示这一行。',speech:true,awaitDisplay:true});assert.equal(r.displayed,true);assert.equal(r.playbackStarted,false)}finally{bridge.attach({});bridge.setContinuity(null)}
})
test('AC05 renderer audio reports real onplaying/onended and interruption with captured sequence',async()=>{
  const vm=require('node:vm'),source=fs.readFileSync(path.join(__dirname,'../src/renderer/overlay/pet.js'),'utf8'),events=[],done=[],audios=[]
  const settle=source.slice(source.indexOf('function settleVoice ('),source.indexOf('/** 说话口型'))
  const play=source.slice(source.indexOf('function playVoice ('),source.indexOf('/** 立刻停止当前语音'))
  const sandbox={voiceSettle:null,voiceSettleSeq:0,voiceSettleFinal:true,nowPlaying:null,curSaySeq:999,spineTalkEnv:null,spineTalkAudio:null,reportPetDelivery:(seq,phase)=>events.push({seq,phase}),setTalking:()=>{},window:{aura:{petVoiceDone:p=>done.push(p)}},Audio:class{constructor(){audios.push(this)}play(){return Promise.resolve()}pause(){}}}
  vm.createContext(sandbox);vm.runInContext(settle+'\n'+play,sandbox)
  const p=sandbox.playVoice('file:///controlled.wav',1,.3,null,{seq:12});audios[0].onplaying();assert.equal(events[0].phase,'playback-started');audios[0].onended();await p
  assert.equal(events.at(-1).phase,'playback-finished');assert.equal(done[0].seq,12)
  const q=sandbox.playVoice('file:///controlled.wav',1,.3,null,{seq:13});audios[1].onplaying();sandbox.settleVoice(true,'interrupt');await q
  assert.equal(events.at(-1).phase,'interrupted');assert.equal(done.at(-1).interrupted,true)
})
test('AC05 diagnostic ring is bounded and strips all content/capabilities',()=>{
  const r=require('../src/main/companion/expressionDelivery').create({limit:4,now:()=>10})
  for(let i=0;i<20;i++)r.record({phase:'suppressed',source:'chatter',traceId:'test:'+i,reason:'resource-busy',text:'PRIVATE',image:'PRIVATE',token:'PRIVATE',role:'role-private'})
  const s=r.status();assert.equal(s.events.length,4);assert.equal(s.counts.suppressed,20);assert.ok(!JSON.stringify(s).includes('PRIVATE'));assert.ok(!JSON.stringify(s).includes('role-private'))
})
test('AC03 game can quote a registered own written artifact once, without reading elsewhere or inventing actions',()=>{
  const fs=require('fs'),path=require('path'),os=require('os'),root=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-active-')),file=path.join(root,'own.md'),at=Date.now()
  fs.writeFileSync(file,'# 自己的稿子\n\n风从窗边转了一圈，把纸页轻轻掀到了下一段。')
  const stat=fs.statSync(file),candidate={id:'act:own',kind:'activity-done',sourceAt:at-10,expiresAt:at+120000,roleId:'role',data:{activityId:'own'}}
  const projection={activityId:'own',roleId:'role',status:'done',depth:'written',artifactRef:{path:file,bytes:stat.size,mtime:stat.mtimeMs}}
  const ownArtifactLine=require('../src/main/companion/activeCompanionship').ownArtifactLine
  try{
    const r=ownArtifactLine({candidate,projection,roleId:'role',root,now:at});assert.ok(r.lines[0].includes('纸页'));assert.equal(r.candidateId,'act:own')
    assert.equal(ownArtifactLine({candidate,projection,roleId:'other',root,now:at}),null)
    assert.equal(ownArtifactLine({candidate,projection:{...projection,depth:'listed'},roleId:'role',root,now:at}),null)
    fs.appendFileSync(file,'\n并行修改')
    assert.equal(ownArtifactLine({candidate,projection,roleId:'role',root,now:at}),null,'drift is not falsely claimed as her known draft')
  }finally{fs.unlinkSync(file);fs.rmdirSync(root)}
})
test('AC05 duplicate surfaces do not double-count a delivery phase; failed audio is not full playback',async()=>{
  const bridge=require('../src/main/petBridge');let cmd
  bridge.setContinuity({userSleepActive:()=>false,outputContext:()=>'single-delivery'})
  bridge.attach({bcast:(ch,p)=>{if(ch==='pet:cmd')cmd=p}})
  try{
    const r=await bridge.invoke('pet_say',{script:'多个显示面只算一条。',speech:false})
    bridge.deliveryAck({...cmd,phase:'displayed'});bridge.deliveryAck({...cmd,phase:'displayed'})
    assert.equal(bridge.deliveryStatus(r.seq).phases.filter(x=>x==='displayed').length,1)
    bridge.deliveryAck({...cmd,phase:'failed',reason:'tts-failed'})
    assert.equal(bridge.deliveryAck({...cmd,phase:'playback-finished'}),false)
  }finally{bridge.attach({});bridge.setContinuity(null)}
})
test('AC02 repeated status reads cannot manufacture high CPU load from millisecond tick quantization',()=>{
  let time=0,idle=0,user=0
  const r=require('../src/main/companion/localTalkResources').create({now:()=>time,exec:()=>({pid:0}),readCpu:()=>[{times:{idle,user}}]})
  r.sample();time=1;user=1;r.sample();assert.equal(r.status().cpuLoad,null)
  time=1000;idle=80;user=20;r.sample();assert.ok(Math.abs(r.status().cpuLoad-.2)<1e-9)
  time=1001;user=21;r.sample();assert.ok(Math.abs(r.status().cpuLoad-.2)<1e-9)
  r.stop()
})
test('AC02 settings readback cannot recreate the retired 12-scene voice default',()=>{
  const text=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
  assert.doesNotMatch(text,/chatterVoiceDailyMax\s*:/)
  assert.match(text,/chatterVoiceChance[^\n]*c\.chatterVoiceChance == null \? 1 :/)
})
test('AC05 receipt sender matches actual main.loadFile overlay index, not the pet script name',()=>{
  const bridge=require('../src/main/petBridge'),main=fs.readFileSync(path.join(__dirname,'../src/main/main.js'),'utf8')
  const match=main.match(/loadFile\(path\.join\(__dirname, '\.\.\/renderer\/overlay\/([^']+)'\)/)
  assert.ok(match,'Read the actual production page from main.loadFile')
  const url=require('node:url').pathToFileURL
  assert.equal(bridge.trustedDeliverySender(url(path.resolve(__dirname,'../src/renderer/overlay/'+match[1])).href+'?display=2'),true)
  for(const name of ['fly','box'])assert.equal(bridge.trustedDeliverySender(url(path.resolve(__dirname,'../src/renderer/danmaku/'+name+'.html')).href),true)
  assert.equal(bridge.trustedDeliverySender(url(path.resolve(__dirname,'../src/renderer/companion/index.html')).href),false)
  assert.equal(bridge.trustedDeliverySender(url(path.resolve(__dirname,'../src/renderer/overlay/pet.html')).href),false)
  assert.equal(bridge.trustedDeliverySender('https://other.invalid/renderer/overlay/index.html'),false)
  assert.equal(bridge.trustedDeliverySender('file:///C:/another-app/src/renderer/overlay/index.html'),false)
})

test('bounded contact session keeps companionship available during quiet reading without inventing presence',()=>{
  const {contactEvidence,expressionGate,FRESH_INPUT_MS}=require('../src/main/companion/activeCompanionship')
  const now=1000000,input={available:true,humanIdleMs:FRESH_INPUT_MS+1000}
  const session={active:true,until:now+1000,source:'recent-user-contact'}
  const gate=expressionGate({input,session,now})
  assert.equal(gate.ok,true);assert.equal(gate.contact.source,'recent-user-contact')
  assert.equal(contactEvidence({input,session,now:session.until}).ok,false,'expiry is a hard bound')
  assert.equal(expressionGate({input,session:{...session,until:now+1000},now,presence:{declaredAway:true}}).why,'presence-unknown')
  assert.equal(expressionGate({input,session:{...session,until:now+1000},now,presence:{sleeping:true}}).why,'presence-unknown')
  assert.equal(expressionGate({input,session:{...session,until:now+1000},now,presence:{soft:true}}).why,'presence-unknown')
  assert.equal(expressionGate({input:{...input,available:false},session:{...session,until:now+1000},now}).why,'presence-unknown')
  assert.equal(expressionGate({input,session:{...session,until:now+1000},now,paused:true}).why,'paused')
})

test('fresh physical interaction is valid contact; stale input without a session stays unknown',()=>{
  const {contactEvidence,FRESH_INPUT_MS}=require('../src/main/companion/activeCompanionship')
  assert.equal(contactEvidence({input:{available:true,humanIdleMs:FRESH_INPUT_MS-1},now:5}).source,'fresh-input')
  assert.equal(contactEvidence({input:{available:true,humanIdleMs:FRESH_INPUT_MS+1},now:5}).source,'stale-input')
  assert.equal(contactEvidence({input:{available:false,humanIdleMs:0},session:{active:true,until:100},now:5}).source,'input-unavailable')
  assert.equal(contactEvidence({input:{available:true,humanIdleMs:null},now:5}).ok,false,'null is not fresh input')
})

test('desktop contact session renews on evidence, expires, and resets on lock/sleep/leave',()=>{
  const {createContactSession,DEFAULT_DURATION_MS}=require('../src/main/companion/contactSession')
  let clock=1000000,locked=false
  let facts={lastLocalAt:clock,input:{available:true,humanAt:clock,humanIdleMs:100}}
  const s=createContactSession({facts:()=>facts,input:()=>facts.input,locked:()=>locked,now:()=>clock})
  assert.equal(s.read().source,'user-message')
  facts={...facts,input:{...facts.input,humanIdleMs:6*60*1000}}
  clock+=5*60*1000
  assert.equal(s.read().source,'bounded-session','reading without input remains within the bounded contact window')
  clock=1000000+DEFAULT_DURATION_MS
  assert.equal(s.read().active,false,'stale evidence expires at the deadline')
  locked=true;assert.equal(s.read().source,'locked');locked=false
  assert.equal(s.read().active,false,'unlock alone does not recreate a contact session')
  facts={...facts,input:{...facts.input,available:false}}
  assert.equal(s.read().source,'input-unavailable')
  facts={...facts,input:{...facts.input,available:true}}
  assert.equal(s.read().active,false,'input source recovery alone does not restore the prior session')
  facts={...facts,lastLocalAt:clock+1};clock+=1
  assert.equal(s.read().source,'user-message')
  facts={...facts,declaredAway:true};assert.equal(s.read().source,'declared-away')
  facts={...facts,declaredAway:false,sleeping:true};assert.equal(s.read().source,'sleep')
})

test('contact session does not revive old input after a blocker or transfer between role workspaces',()=>{
  const {createContactSession}=require('../src/main/companion/contactSession')
  let clock=1000000,locked=false
  let facts={roleId:'a',workspace:'one',lastLocalAt:0,input:{available:true,humanAt:clock,humanIdleMs:0}}
  const s=createContactSession({facts:()=>facts,locked:()=>locked,now:()=>clock})
  assert.equal(s.read().active,true)
  clock+=1000;locked=true;s.read();locked=false
  assert.equal(s.read().active,false,'fresh-looking pre-lock input cannot revive the session')
  clock+=1;facts.input.humanAt=clock;assert.equal(s.read().active,true)
  clock+=1;facts={...facts,roleId:'b',workspace:'two'}
  assert.equal(s.read().active,false,'old evidence cannot transfer to a new role')
  clock+=1;facts.lastLocalAt=clock;assert.equal(s.read().active,true)
  facts.input={...facts.input,available:false};clock+=1;s.read()
  facts.input={...facts.input,available:true};assert.equal(s.read().active,false)
  clock-=100;assert.equal(s.read().active,false,'clock rollback does not extend an earlier window')
})
