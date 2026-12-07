'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const root=path.resolve(__dirname,'..')
function hostFixture({receipt={displayed:true,seq:1},changeContext=false,danmaku=false}={}){
  const source=fs.readFileSync(path.join(root,'src/main/companion/index.js'),'utf8'),notes=[],calls=[],events=[]
  let context='role-a'
  const bridge={invoke:async(_name,args)=>{calls.push(args);if(changeContext)context='role-b';return receipt},subtitle:()=>{}}
  const sandbox={require:p=>p==='../petBridge'?bridge:p==='../assistant'?{pushExternalReply:()=>notes.push('history'),ledgerNote:()=>notes.push('ledger')}:p==='../danmaku'?{isOn:()=>danmaku}:null,
    replyText:{plainText:x=>x},activeExpressionGate:()=>({ok:true}),sleepQuietNow:()=>false,presenceClaims:{claimsReturn:()=>false,clean:x=>x},outputContext:()=>context,
    curRoleId:()=>context,cfg:()=>({}),inner:{hushAllows:()=>true,displeasure:()=>0,state:()=>({}),speechIntent:()=> 'ask',noteSay:()=>notes.push('say'),noteSayTimeout:()=>notes.push('wait')},
    expressionDelivery:{record:e=>events.push(e)},statBump:()=>notes.push('stat'),noteSpoke:()=>notes.push('spoke'),chatterBody:async()=>{},remote:{noteSay:()=>notes.push('remote')},
    subtitleFor:async()=>'',subtitleTarget:()=>danmaku?'zh':'',setTimeout:()=>({}),log:()=>{}}
  vm.createContext(sandbox)
  for(const [name,end]of [['sayProactive','/**\n * 0.76.0'],['sayNarration','/** 0.46.0 朗读判定']]){
    const start=source.indexOf('async function '+name+' (');const stop=source.indexOf(end,start)
    assert.ok(start>=0&&stop>start);vm.runInContext(source.slice(start,stop),sandbox)
  }
  return{run:(kind,opts)=>sandbox[kind]('接着自己的草稿。',opts),notes,calls,events}
}
test('AC05 production proactive exit cannot book display, voice or waiting before an actual receipt',async()=>{
  const f=hostFixture({receipt:{seq:1,displayed:false,playbackStarted:false,reason:'transport-failed'}})
  const r=await f.run('sayProactive');assert.equal(f.calls[0].awaitDisplay,true);assert.equal(r.outcome,'failed');assert.equal(r.spoken,false);assert.deepEqual(f.notes,[])
})
test('AC05 production proactive text-only receipt never claims audible playback; ask-nudge creates no waiting loop',async()=>{
  const f=hostFixture({danmaku:true});const r=await f.run('sayProactive',{kind:'ask-nudge'})
  assert.equal(f.calls[0].dmHold,false);assert.equal(r.displayed,true);assert.equal(r.spoken,false);assert.equal(r.outcome,'displayed');assert.ok(!f.notes.includes('wait'))
})
for(const name of ['sayProactive','sayNarration'])test('AC03/05 '+name+' cannot write a late old-role receipt to the new role',async()=>{
  const f=hostFixture({changeContext:true});const r=await f.run(name)
  assert.equal(r.reason,'stale');assert.deepEqual(f.notes,[])
})
test('AC05 chatter waits for the last requested audio even when display precedes speech-requested',async()=>{
  const order=[];const c=require('../src/main/companion/chatter').createChatter({now:()=>new Date(2026,10,25,12).getTime(),free:()=>true,state:()=>({}),cfgGet:()=>({}),presence:()=> 'here',
    topicMaterial:()=>({block:'已保存的草稿',category:'own-work'}),chat:async()=>({content:'自己的草稿留在下一页。'}),say:async()=>({displayed:true,speech:true,speechRequested:false,seq:1000000}),waitVoiceDone:async()=>{order.push('audio-ended');return true},rhythm:{askFree:()=>({ok:true}),status:()=>({}),note:()=>order.push('rhythm')}})
  c.start();try{await c._tick();assert.deepEqual(order,['audio-ended','rhythm'])}finally{c.stop()}
})
test('AC03/05 stopped chatter drops an in-flight old-role receipt before narration and candidate consumption',async()=>{
  const notes=[];let c;c=require('../src/main/companion/chatter').createChatter({now:()=>new Date(2026,10,25,12).getTime(),free:()=>true,state:()=>({}),cfgGet:()=>({}),presence:()=> 'here',
    topicMaterial:()=>({block:'已保存的草稿',category:'own-work'}),chat:async()=>({content:'这一页自己的稿子刚写好。'}),say:async()=>{c.stop();return{displayed:true,seq:1}},note:t=>notes.push(t),onDelivered:()=>notes.push('consumed')})
  c.start();try{await c._tick();assert.deepEqual(notes,[]);assert.equal(c.status().count,0)}finally{c.stop()}
})
test('AC02 incomplete resource samples never admit a cold 4B request',()=>{
  const gate=require('../src/main/companion/activeCompanionship').resourceGate
  const ready={cpuLoad:.1,gpuLoad:.1,freeBytes:8*1024**3,ageMs:0}
  for(const p of [{freeBytes:undefined},{freeBytes:NaN},{ageMs:NaN},{ageMs:-1},{cpuLoad:-1},{gpuLoad:-1}])assert.equal(gate({...ready,...p}).ok,false,JSON.stringify(p))
  assert.equal(gate(ready).ok,true)
})
test('AC02 IPv6 local pending ownership survives process restart and blocks new work until stop proof',()=>{
  let blocked=false
  const t=require('../src/main/companion/localTalkTask').create({bus:{setBackgroundStopUnknown:v=>blocked=v},persist:{load:()=>({url:'http://[::1]:11434/v1',model:'qwen3.5:4b',traceId:'old-task'})}})
  assert.equal(t.status().quarantined,true);assert.equal(blocked,true)
})
test('AC02/05 one trace follows chatter generation, actual local request and confirmed display',async()=>{
  const bus=require('../src/main/companion/inferBus').createInferBus(),providerEvents=[],events=[],display=[]
  const task=require('../src/main/companion/localTalkTask').create({bus,admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),audit:e=>providerEvents.push(e),
    fetchImpl:async()=>({ok:true,body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"自己的草稿换到下一页。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));c.close()}})})})
  const c=require('../src/main/companion/chatter').createChatter({topicMaterial:()=>({block:'已保存的草稿',category:'own-work'}),now:()=>new Date(2026,10,25,12).getTime(),free:()=>true,state:()=>({}),cfgGet:()=>({}),presence:()=> 'here',chat:a=>task.run(a),audit:e=>events.push(e),say:async(t,o)=>{display.push(o);return{displayed:true}}})
  c.start();try{await c._tick();assert.equal(display.length,1);const trace=display[0].traceId;assert.ok(events.some(e=>e.phase==='generated'&&e.traceId===trace));assert.ok(providerEvents.length>=2);assert.ok(providerEvents.every(e=>e.traceId===trace))}finally{c.stop();bus.stop()}
})
for(const name of ['studySpeak','watchSpeak'])test('AC05 '+name+' preserves factual state after a failed outlet and books only confirmed delivery',async()=>{
  const source=fs.readFileSync(path.join(root,'src/main/companion/index.js'),'utf8')
  const start=source.indexOf('async function '+name+' ('),end=source.indexOf(name==='studySpeak'?'function studyTick':'function watchNote',start)
  for(const delivered of [false,true]){
    const notes=[],s={lastUserAt:0},sandbox={makeStudyLine:async()=> '自己的事项。',makeWatchLine:async()=> '自己的事项。',sayProactive:async()=>({displayed:delivered,outcome:delivered?'displayed':'failed'}),
      expression:{countsAsSaid:r=>r.displayed===true},study:{onFail:()=>notes.push('failed'),onSent:()=>notes.push('sent')},studyWatch:{noteSaid:()=>notes.push('sent')},studySess:null,watchSt:null,studyTrayPoke:()=>{},log:()=>{}}
    vm.createContext(sandbox);vm.runInContext(source.slice(start,end),sandbox)
    assert.equal(await sandbox[name]('test',s),delivered)
    assert.equal(notes.includes('sent'),delivered)
  }
})
test('AC05 legacy callers receive one trace across display and playback receipts',async()=>{
  const bridge=require('../src/main/petBridge'),audit=require('../src/main/companion/expressionDelivery').singleton;let cmd
  bridge.setContinuity({userSleepActive:()=>false,outputContext:()=> 'trace-role'})
  bridge.attach({bcast:(ch,p)=>{if(ch==='pet:cmd'){cmd=p;queueMicrotask(()=>bridge.deliveryAck({...p,phase:'displayed'}))}}})
  try{
    const r=await bridge.invoke('pet_say',{script:'一条真实的自己的事项。',speech:true,awaitDisplay:true})
    bridge.deliveryAck({...cmd,phase:'playback-started'});bridge.deliveryAck({...cmd,phase:'playback-finished'})
    const events=audit.status().events.filter(e=>e.seq===r.seq)
    assert.equal(events.length,3);assert.ok(events.every(e=>e.traceId===events[0].traceId&&e.source==='pet'&&e.role));assert.match(events[0].traceId,/^pet:[\w-]+$/)
  }finally{if(cmd)bridge.voiceDone({seq:cmd.seq,reason:'ended'});bridge.attach({});bridge.setContinuity(null)}
})
