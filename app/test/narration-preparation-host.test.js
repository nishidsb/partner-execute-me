'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
const speechSource=fs.readFileSync(path.join(__dirname,'../src/main/companion/speechOrchestrator.js'),'utf8')
const {createPreparation}=require('../src/main/companion/narrationPreparation')
const {normalizeSayText}=require('../src/main/petBridge')
function fn(name){
  const src = name === 'cancelSpeech' ? speechSource : source
  const m=new RegExp('^([ ]*)(?:async )?function '+name+' \\(', 'm').exec(src)
  assert.ok(m,name)
  const close='\n'+(m[1]||'')+'}'
  const end=src.indexOf(close,m.index)
  return src.slice(m.index,end+close.length)
}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}}
const flush=()=>new Promise(r=>setImmediate(r))
function harness(){
  const state={scope:0,role:'a',scene:'desk',saySeq:1,voice:{ttsMode:'api',chatterVoiceOn:true,replyLang:'ja'},parent:'playing',gate:true,resources:true,normalHandoff:false}
  const requests=[],deliveries=[],notes=[],events=[],cancelled=[]
  let host
  const bridge={normalizeSayText,voiceOutcome:()=>({status:state.parent}),voiceStats:()=>({saySeq:state.saySeq}),
    invoke:async(name,args)=>{deliveries.push({name,args});return{displayed:true,seq:9}},
    preparedSay:async(args,voice)=>{deliveries.push({args,voice});if(state.normalHandoff)host.cancel('renderer-interrupt',{senderId:1,requestId:'parent'});return{displayed:true,playbackStarted:true,seq:9}},subtitle:()=>{}}
  const sandbox={AbortController,Date,Promise,JSON,
    require:name=>name==='./narrationPreparation'?{createPreparation}:name==='../../shared/speech-script'?require('../src/shared/speech-script'):name==='node:crypto'?require('node:crypto'):name==='../petBridge'?bridge:name==='../danmaku'?{isOn:()=>false}:name==='../assistant'?{ledgerNote:a=>notes.push(a),ledgerPatchSub:()=>{}}:null,
    cfg:()=>state.voice,character:{get:()=>({voice:{id:'card'}})},curRoleId:()=>state.role,outputContext:()=>JSON.stringify([state.role,state.scope]),chatterSceneKey:()=>state.scene,
    activeExpressionGate:args=>({ok:state.gate,why:'gate',args}),talkResources:{status:()=>({ageMs:0,freeBytes:state.resources?8*1024**3:0,cpuLoad:.1,foregroundGpuLoad:.1})},activeCompanionship:{resourceGate:()=>({ok:state.resources})},isGameHeavyNow:()=>false,
    synthesizeOne:(text,config,ac,current,roleId)=>{const d=deferred();requests.push({text,config,signal:ac.signal,current,roleId,d});return d.promise},spokenOnly:normalizeSayText,subtitleFor:async()=> '字幕',
    replyText:{plainText:s=>s},presenceClaims:{claimsReturn:()=>false,clean:s=>s},sleepQuietNow:()=>false,
    expressionDelivery:{record:e=>events.push(e)},inner:{hushAllows:()=>true},statBump:()=>notes.push('stat'),noteSpoke:()=>notes.push('spoke'),chatterBody:async()=>{},remote:{noteSay:()=>{}},log:()=>{},
    ttsLocal:{cancelPending:r=>cancelled.push(r)},ttsTiming:{cancel:()=>{}},getNarrationPreparation:()=>sandbox.narrationPreparation,bcast:()=>{},setTimeout:()=>({})}
  vm.createContext(sandbox)
  vm.runInContext(`var narrationPreparation=null;let curWsDir='workspace-a',speakRunSeq=1,speakAbortCtl=null,speakOwner={senderId:1,requestId:'parent'},speechSessions=null;const imSpeechRuns=new Map();
    ${['localModelAdmission','narrationPreparationContext','narrationPreparationAdmission','getNarrationPreparation','prepareNarration','sayNarration','cancelSpeech'].map(fn).join('\n')}
    globalThis.host={prepare:prepareNarration,say:sayNarration,cancel:cancelSpeech,invalidate:r=>narrationPreparation?.invalidate(r),workspace:w=>{curWsDir=w},generation:()=>speakRunSeq};`,sandbox)
  host=sandbox.host
  return{host,state,requests,deliveries,notes,events,cancelled}
}
test('production prepare uses normalized final say text and shared synthesizer without a new speech generation or ledger',async()=>{
  const h=harness();const token=h.host.prepare('【起身】  次の 話。 <笑>',{parentSeq:1});assert.ok(token);await flush()
  assert.equal(h.requests.length,1);assert.equal(h.requests[0].text,'次の 話。');assert.equal(h.requests[0].roleId,'a');assert.equal(h.host.generation(),1)
  assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
  h.requests[0].d.resolve({ok:true,url:'prepared.wav',env:[1],speed:1.1});await flush();h.state.parent='ended';h.state.normalHandoff=true
  const rr=await h.host.say('【起身】  次の 話。 <笑>',{speech:true,preparationToken:token})
  assert.equal(rr.playbackStarted,true);assert.equal(h.deliveries.length,1);assert.equal(h.deliveries[0].voice.url,'prepared.wav');assert.equal(h.deliveries[0].voice.caption,'字幕')
  assert.equal(h.requests.length,1);assert.ok(h.notes.length>0,'only the confirmed outlet may book delivery')
})
for(const status of ['failed','interrupted','timeout','playing','pending'])test('production successor refuses its parent '+status+' without resynthesis or delivery',async()=>{
  const h=harness();const token=h.host.prepare('次の話。',{parentSeq:1});await flush();h.requests[0].d.resolve({ok:true,url:'private.wav'});h.state.parent=status
  const rr=await h.host.say('次の話。',{speech:true,preparationToken:token});assert.equal(rr.displayed,false);assert.equal(h.requests.length,1);assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})
for(const mutation of [h=>{h.state.scope++},h=>{h.state.scene='other'},h=>{h.state.role='b'},h=>{h.host.workspace('workspace-b')},h=>{h.state.voice={...h.state.voice,ttsSpeed:1.2}},h=>{h.state.saySeq++}])test('production preparation cannot cross output, scene, role, workspace, voice or intervening say scope',async()=>{
  const h=harness();const token=h.host.prepare('次の話。',{parentSeq:1});await flush();h.requests[0].d.resolve({ok:true,url:'private.wav'});h.state.parent='ended';mutation(h)
  const rr=await h.host.say('次の話。',{speech:true,preparationToken:token});assert.equal(rr.displayed,false);assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})
test('production user-stop revokes an already waiting claim and ignores late synthesis',async()=>{
  const h=harness();const token=h.host.prepare('次の話。',{parentSeq:1});await flush();h.state.parent='ended';const result=h.host.say('次の話。',{speech:true,preparationToken:token});await flush()
  h.host.cancel('user-stop');assert.equal(h.requests[0].signal.aborted,true);assert.equal((await result).displayed,false)
  h.requests[0].d.resolve({ok:true,url:'late.wav'});await flush();assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})
test('production failed preparation does not retry synthesis or use a different outlet',async()=>{
  const h=harness();const token=h.host.prepare('次の話。',{parentSeq:1});await flush();h.requests[0].d.resolve({ok:false,fallback:true});h.state.parent='ended'
  assert.equal((await h.host.say('次の話。',{speech:true,preparationToken:token})).displayed,false);assert.equal(h.requests.length,1);assert.deepEqual(h.deliveries,[])
})
for(const setting of ['chatterVoiceOn','chatterOn','chatterVoiceChance','focusUntil'])test('production settings '+setting+' ABA retires an already prepared successor',async()=>{
  const h=harness();h.state.voice[setting]=setting==='focusUntil'?0:true
  const patchSandbox={cfg:()=>h.state.voice,desktopAwarenessInst:null,store:{patchGlobal:({companion})=>{h.state.voice=companion}},
    narrationPreparation:{invalidate:r=>h.host.invalidate(r)},cancelSpeech:r=>h.host.cancel(r),
    log:()=>{},syncUserProfile:()=>{}}
  vm.createContext(patchSandbox);vm.runInContext(fn('patchCfg'),patchSandbox)
  const token=h.host.prepare('次の話。',{parentSeq:1});assert.ok(token);await flush()
  h.requests[0].d.resolve({ok:true,url:'retired.wav'});await flush()
  const original=h.state.voice[setting]
  patchSandbox.patchCfg({[setting]:setting==='focusUntil'?Date.now()+60000:false})
  patchSandbox.patchCfg({[setting]:original})
  h.state.parent='ended'
  assert.equal((await h.host.say('次の話。',{speech:true,preparationToken:token})).displayed,false)
  assert.equal(h.requests.length,1);assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})

test('production preparation and commit both preserve resource and expression refusal',async()=>{
  const h=harness();h.state.resources=false;assert.equal(h.host.prepare('次の話。',{parentSeq:1}),null);h.state.resources=true
  const token=h.host.prepare('次の話。',{parentSeq:1});await flush();h.requests[0].d.resolve({ok:true,url:'private.wav'});h.state.parent='ended';h.state.resources=false
  assert.equal((await h.host.say('次の話。',{speech:true,preparationToken:token})).displayed,false);assert.deepEqual(h.deliveries,[])
})
test('adopting owned audio tolerates its own compute load while still yielding to stale samples, CPU saturation and foreground GPU',()=>{
  const resources={ageMs:0,cpuLoad:.7,gpuLoad:.6,freeBytes:2*1024**3,foregroundGpuLoad:.1}
  const sandbox={cfg:()=>({ttsMode:'api'}),activeExpressionGate:()=>({ok:true}),talkResources:{status:()=>resources},isGameHeavyNow:()=>false,
    activeCompanionship:require('../src/main/companion/activeCompanionship')}
  vm.createContext(sandbox);vm.runInContext(fn('localModelAdmission')+'\n'+fn('narrationPreparationAdmission'),sandbox)
  assert.equal(sandbox.narrationPreparationAdmission(1,'prepare').ok,false,'a new speculative job requires cold admission')
  assert.equal(sandbox.narrationPreparationAdmission(1,'commit').ok,true,'already-owned synthesis is not denied for its own load')
  for(const [key,value]of [['ageMs',45001],['cpuLoad',.95],['foregroundGpuLoad',.4],['freeBytes',100]]){
    const previous=resources[key];resources[key]=value;assert.equal(sandbox.narrationPreparationAdmission(1,'commit').ok,false,key);resources[key]=previous
  }
})
test('only the verified current playing parent can exempt self-speech busy; every other gate remains effective',()=>{
  const state={seq:4,parent:'playing',chat:false,locked:false,sleeping:false,paused:false,hush:true,focused:false,game:false}
  const { createPresenceGate } = require('../src/main/companion/presenceGate')
  const gate = createPresenceGate({
    presence: { createPresence: () => ({ get: () => ({}), state: () => 'here' }) },
    inputSource: { singleton: { snapshot: () => ({}) }, idleSec: () => 0 },
    activeCompanionship: { expressionGate: args => args },
    contactSessionMod: { createContactSession: () => ({ read: () => ({}), reset: () => {} }) },
    sleepQuietNow: () => state.sleeping,
    getNudgeRec: () => ({}),
    cfg: () => ({ petPaused: state.paused }),
    study: { active: () => state.focused },
    getStudySess: () => null,
    inner: { hushAllows: () => state.hush },
    chatBusy: () => state.chat,
    isGameHeavyNow: () => state.game,
    getPetBridge: () => ({ voiceStats: () => ({ lastSpeakSeq: state.seq }), voiceOutcome: () => ({ status: state.parent }), speaking: () => true }),
    getPowerMonitor: () => ({ getSystemIdleState: () => state.locked ? 'locked' : 'active' }),
    getInUse: () => ({ now: () => false }),
    log: () => {}
  })
  assert.equal(gate.activeExpressionGate({preparationParentSeq:4}).busy,false)
  assert.equal(gate.activeExpressionGate().busy,true)
  state.seq=5;assert.equal(gate.activeExpressionGate({preparationParentSeq:4}).busy,true);state.seq=4;state.parent='failed';assert.equal(gate.activeExpressionGate({preparationParentSeq:4}).busy,true)
  state.parent='playing';for(const [key,value]of [['chat','busy'],['sleeping','sleeping'],['paused','paused'],['focused','focused'],['game','game'],['locked','locked']]){state[key]=true;assert.equal(gate.activeExpressionGate({preparationParentSeq:4})[value],true,key);state[key]=false}
  state.hush=false;assert.equal(gate.activeExpressionGate({preparationParentSeq:4}).hush,true)
})
