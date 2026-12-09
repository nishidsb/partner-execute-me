'use strict'

// Production host/bridge/renderer functions with synthetic asynchronous
// transports only. No browser, Audio device, model, configuration or user data.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const speechScript=require('../src/shared/speech-script')
const hostSource=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
const rendererSource=fs.readFileSync(path.join(__dirname,'../src/renderer/overlay/pet.js'),'utf8')
const flush=()=>new Promise(resolve=>setImmediate(resolve))
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}}
function implementation(source,name){
 const start=new RegExp('^(?:  )?(?:async )?function '+name+' \\(','m').exec(source)
 assert.ok(start,'Missing production function '+name)
 const indent=source.slice(start.index).startsWith('  ')?'  ':''
 const end=source.indexOf('\n'+indent+'}',start.index);assert.notEqual(end,-1)
 return source.slice(start.index,end+indent.length+2)
}

function narrationHarness({subtitlePending=false,preparedPending=false,receiptPending=false}={}){
 const subtitle=deferred(),prepared=deferred(),receipt=deferred(),deliveries=[],notes=[],events=[]
 const state={current:true,game:subtitlePending}
 const bridge={normalizeSayText:s=>s,invoke:async(name,args)=>{deliveries.push({name,args});return receiptPending?receipt.promise:{displayed:true,seq:8}},preparedSay:async(args,voice)=>{deliveries.push({args,voice});return receiptPending?receipt.promise:{displayed:true,seq:8,playbackStarted:true}},subtitle(){}}
 const sourceCurrent=()=>state.current
 const sandbox={Promise,Date,JSON,setTimeout:()=>({unref(){}}),
  activeExpressionGate:()=>({ok:true}),sleepQuietNow:()=>false,presenceClaims:{claimsReturn:()=>false,clean:s=>s},replyText:{plainText:s=>s},outputContext:()=> 'fixture-role/workspace',curRoleId:()=> 'fixture-role',
  inner:{hushAllows:()=>true},cfg:()=>({chatterVoiceOn:true,subLang:'zh'}),expressionDelivery:{record:e=>events.push(e)},log(){},subtitleTarget:()=>true,subtitleFor:()=>subtitlePending?subtitle.promise:Promise.resolve('字幕'),
  getNarrationPreparation:()=>({claim:()=>preparedPending?prepared.promise:Promise.resolve({ok:true,voice:{url:'prepared.wav'}})}),
  statBump:()=>notes.push('stat'),noteSpoke:()=>notes.push('spoke'),chatterBody:async()=>{},remote:{noteSay:()=>{}},
  require:name=>name==='../petBridge'?bridge:name==='../danmaku'?{isOn:()=>state.game}:name==='../assistant'?{ledgerNote:row=>notes.push(row),ledgerPatchSub(){}}:null}
 vm.createContext(sandbox);vm.runInContext(implementation(hostSource,'sayNarration'),sandbox)
 return{state,deliveries,notes,events,subtitle,prepared,receipt,sourceCurrent,say:sandbox.sayNarration}
}
test('ordinary narration without a source guard still reaches its existing outlet',async()=>{
 const h=narrationHarness(),result=await h.say('普通自语。',{speech:false})
 assert.equal(result.displayed,true);assert.equal(h.deliveries.length,1);assert.ok(h.notes.length>0)
})
test('healthy guarded narration forwards its exact validator to the bridge',async()=>{
 const h=narrationHarness(),result=await h.say('材料里的比较。',{speech:true,sourceCurrent:h.sourceCurrent})
 assert.equal(result.displayed,true);assert.equal(h.deliveries.length,1);assert.equal(h.deliveries[0].args.sourceCurrent,h.sourceCurrent)
})
test('narration rejects source loss while awaiting game subtitles before invoking the bridge',async()=>{
 const h=narrationHarness({subtitlePending:true}),run=h.say('材料里的比较。',{speech:false,sourceCurrent:h.sourceCurrent})
 await flush();h.state.current=false;h.subtitle.resolve('迟到字幕')
 assert.equal((await run).displayed,false);assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})
test('narration rejects source loss while claiming prepared audio before invoking the bridge',async()=>{
 const h=narrationHarness({preparedPending:true}),run=h.say('材料里的比较。',{speech:true,preparationToken:'synthetic-private-token',sourceCurrent:h.sourceCurrent})
 await flush();h.state.current=false;h.prepared.resolve({ok:true,voice:{url:'late-prepared.wav'}})
 assert.equal((await run).displayed,false);assert.deepEqual(h.deliveries,[]);assert.deepEqual(h.notes,[])
})
test('late transport receipts cannot book a narration after its source has failed',async()=>{
 const h=narrationHarness({receiptPending:true}),run=h.say('材料里的比较。',{speech:false,sourceCurrent:h.sourceCurrent})
 await flush();assert.equal(h.deliveries.length,1);h.state.current=false;h.receipt.resolve({displayed:true,seq:8})
 assert.equal((await run).displayed,false);assert.deepEqual(h.notes,[])
})

function bridgeHarness(){
 const commands=[],events=[]
 const sandbox={module:{exports:{}},__dirname:path.join(__dirname,'../src/main'),URL,Date,Promise,JSON,Map,Set,Symbol,
  setTimeout:()=>({unref(){}}),clearTimeout(){},
  require:name=>name==='./store'?{get:()=>({global:{companion:{}}})}:name==='./logger'?{log(){}}:name==='electron'?{}:name==='./danmaku'?{isOn:()=>false}:name==='./companion/presenceClaims'?{claimsReturn:()=>false}:name==='./companion/expressionDelivery'?{singleton:{record:e=>events.push(e)}}:require(name)}
 vm.createContext(sandbox);vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/main/petBridge.js'),'utf8'),sandbox,{filename:'production-source-bound-petBridge.js'})
 const bridge=sandbox.module.exports;bridge.attach({bcast:(channel,cmd)=>commands.push({channel,cmd})})
 return{bridge,commands,events}
}
test('bridge normal unguarded say preserves its display receipt path',async()=>{
 const h=bridgeHarness(),result=await h.bridge.invoke('pet_say',{script:'普通台词。',speech:false}),cmd=h.commands[0].cmd
 assert.equal(cmd.sourceBound===true,false);assert.equal(h.bridge.deliveryAck({seq:result.seq,deliveryKey:cmd.deliveryKey,phase:'displayed'}),true)
})
test('bridge retains source validators by exact seq/key and emits only a sourceBound flag',async()=>{
 const h=bridgeHarness();let current=true
 const result=await h.bridge.invoke('pet_say',{script:'材料里的比较。',speech:false,sourceCurrent:()=>current}),cmd=h.commands[0].cmd
 assert.equal(cmd.sourceBound,true);assert.equal(Object.hasOwn(cmd,'sourceCurrent'),false)
 assert.equal(typeof h.bridge.deliveryCurrent,'function');assert.equal(h.bridge.deliveryCurrent({seq:result.seq,deliveryKey:cmd.deliveryKey}),true)
 assert.equal(h.bridge.deliveryCurrent({seq:result.seq,deliveryKey:'forged-key'}),false);assert.equal(h.bridge.deliveryCurrent({seq:result.seq+200,deliveryKey:cmd.deliveryKey}),false)
 current=false;assert.equal(h.bridge.deliveryCurrent({seq:result.seq,deliveryKey:cmd.deliveryKey}),false)
})
test('bridge refuses already-invalid source validators before broadcasting',async()=>{
 const h=bridgeHarness(),result=await h.bridge.invoke('pet_say',{script:'失效材料。',speech:false,sourceCurrent:()=>false})
 assert.equal(result.displayed===true,false);assert.equal(h.commands.length,0)
})
test('bridge validator exceptions fail closed after the original command was admitted',async()=>{
 const h=bridgeHarness();let invalid=false
 const result=await h.bridge.invoke('pet_say',{script:'材料里的比较。',speech:false,sourceCurrent:()=>{if(invalid)throw Error('synthetic-source-unreadable');return true}}),cmd=h.commands[0].cmd
 assert.equal(typeof h.bridge.deliveryCurrent,'function');invalid=true;assert.equal(h.bridge.deliveryCurrent({seq:result.seq,deliveryKey:cmd.deliveryKey}),false)
})

function rendererHarness({leadPending=false,ttsPending=false,batch=false,probe}={}){
 const audio=[],captions=[],receipts=[],done=[],actions=[],pending=[],probes=[],tts=deferred(),lead=deferred()
 const state={current:true}
 let onSegment
 class FixtureAudio{
  constructor(url){this.url=url;this.playCalls=0;audio.push(this)}
  play(){this.playCalls++;return Promise.resolve()}
  pause(){this.paused=true}
 }
 const ctx=vm.createContext({Audio:FixtureAudio,window:{speechScript,replyText:{speechText:s=>String(s)},aura:{
  petDeliveryCurrent:async payload=>{probes.push(payload);return probe?probe(payload):state.current},
  speakReply:()=>ttsPending?tts.promise:Promise.resolve({ok:true,url:'fixture-tts.wav'}),cancelSpeech(){},petVoiceDone:value=>done.push(value),
  ...(batch?{speakBatch:async()=>({ok:true,id:81,count:1}),onSpeakSeg:fn=>{onSegment=fn;return()=>{onSegment=null}}}:{})}},
  petHosted:true,readReply:true,askId:null,bubble:{hidden:true,getBoundingClientRect:()=>({width:100,height:30})},document:{visibilityState:'visible'},requestAnimationFrame:fn=>fn(),setTimeout:()=>({unref(){}}),clearTimeout(){},syncRoamHold(){},bubbleKeep(){},setTalking(){},
  reportPetDelivery:(...args)=>receipts.push(args),playActions:(acts,opts)=>{actions.push(Array.from(acts));return leadPending&&opts?.source==='say-lead'?lead.promise:Promise.resolve()},
  bubbleShow:text=>{captions.push(text);ctx.bubble.hidden=false;vm.runInContext('bubbleSeq++',ctx)},pending,console:{warn(){}}})
 const start=rendererSource.indexOf("        case 'say': {",rendererSource.indexOf('if (window.aura.onPetCmd)')),end=rendererSource.indexOf("        case 'ask':",start)
 assert.ok(start>0&&end>start)
 vm.runInContext(`
  let nowPlaying=null,voiceSettle=null,voiceSettleSeq=0,voiceSettleFinal=true,spineTalkEnv=null,spineTalkAudio=null
  let readSeq=0,curSaySeq=0,speechRequestId=null,speechBatchCaptions=false,assistantSpeechCancel=()=>{}
  let bubbleSeq=0,bubbleTimer=null,holdBubble=false,voiceBubbleOwner=0
  const petDeliveryKeys=new Map(),speechCancelWaiters=new Set()
  function isQuiet(){return false}
  ${['settleVoice','playVoice','stopVoice','cancelSpeechPlayback','cleanForSpeech','splitSpeechScript','speakScriptBatch','speakReplyText','bubbleHoldVoice'].map(n=>implementation(rendererSource,n)).join('\n')}
  const holdVoice=bubbleHoldVoice; bubbleHoldVoice=(...args)=>{const run=holdVoice(...args);pending.push(run);return run}
  globalThis.host={say:async cmd=>{switch(cmd.kind){${rendererSource.slice(start,end)}}},direct:speakReplyText,stop:cancelSpeechPlayback}
 `,ctx,{filename:'production-project-work-outlet-renderer.js'})
 return{...ctx.host,ctx,state,audio,captions,receipts,done,actions,pending,probes,tts,lead,segment:value=>{assert.equal(typeof onSegment,'function');onSegment(value)},playCalls:()=>audio.reduce((n,a)=>n+a.playCalls,0)}
}
const preparedVoice={url:'fixture-prepared.wav',caption:'材料中的比较。'}
const command=extra=>({kind:'say',seq:10,deliveryKey:'synthetic-private-delivery-key',text:'材料中的比较。',sourceBound:true,preparedVoice,...extra})
async function stopRenderer(h){h.stop();await Promise.allSettled(h.pending)}
test('unguarded renderer prepared commands keep synchronous Audio.play and onset captions',async()=>{
 const h=rendererHarness()
 try{await h.say(command({sourceBound:undefined}));assert.equal(h.playCalls(),1);h.audio[0].onplaying();assert.deepEqual(h.captions,['材料中的比较。']);h.audio[0].onended();await Promise.all(h.pending);assert.equal(h.probes.length,0)}finally{await stopRenderer(h)}
})
test('healthy source-bound renderer prepared commands still play and reveal only onplaying',async()=>{
 const h=rendererHarness()
 try{await h.say(command());await flush();assert.ok(h.probes.length>0);assert.equal(h.playCalls(),1);assert.deepEqual(h.captions,[]);h.audio[0].onplaying();await flush();assert.deepEqual(h.captions,['材料中的比较。']);h.audio[0].onended();await Promise.all(h.pending)}finally{await stopRenderer(h)}
})
for(const speech of [false,true])test('renderer source-bound '+(speech?'prepared voice':'caption')+' is refused after lead animation loses its source',async()=>{
 const h=rendererHarness({leadPending:true})
 try{const run=h.say(command({speak:speech,lead:['wave']}));await flush();h.state.current=false;h.lead.resolve();await run;await flush();assert.equal(h.playCalls(),0);assert.deepEqual(h.captions,[]);assert.equal(h.receipts.some(r=>['displayed','playback-started'].includes(r[1])),false)}finally{await stopRenderer(h)}
})
test('renderer TTS completion cannot play or reveal captions after its source becomes invalid',async()=>{
 const h=rendererHarness({ttsPending:true})
 try{await h.say(command({preparedVoice:undefined}));await flush();h.state.current=false;h.tts.resolve({ok:true,url:'late-fixture-tts.wav'});await flush();assert.equal(h.playCalls(),0);assert.deepEqual(h.captions,[]);assert.equal(h.receipts.some(r=>['displayed','playback-started'].includes(r[1])),false)}finally{await stopRenderer(h)}
})
test('renderer prepared playback awaits its final source probe before Audio.play',async()=>{
 const h=rendererHarness(),probe=deferred()
 try{const run=h.direct('材料中的比较。',{seq:10,preparedVoice,sourceCurrent:()=>probe.promise,onCaption:text=>h.captions.push(text)});await flush();assert.equal(h.playCalls(),0);probe.resolve(false);await flush();assert.equal(h.playCalls(),0);assert.deepEqual(h.captions,[]);h.stop();await run}finally{probe.resolve(false);await stopRenderer(h)}
})
test('renderer source-bound commands fail closed when host source validation IPC is missing',async()=>{
 const h=rendererHarness();delete h.ctx.window.aura.petDeliveryCurrent
 try{await h.say(command());await flush();assert.equal(h.playCalls(),0);assert.deepEqual(h.captions,[])}finally{await stopRenderer(h)}
})
test('unguarded renderer sentence-batch controls still play their actual ready segment',async()=>{
 const h=rendererHarness({batch:true})
 try{await h.say(command({preparedVoice:undefined,sourceBound:undefined}));await flush();assert.equal(h.playCalls(),0);h.segment({id:81,i:0,url:'fixture-segment.wav',caption:'合成段字幕。'});await flush();assert.equal(h.playCalls(),1);h.audio[0].onplaying();assert.deepEqual(h.captions,['合成段字幕。']);h.audio[0].onended();await Promise.all(h.pending)}finally{await stopRenderer(h)}
})
test('renderer sentence-batch readiness cannot play a segment after its source fails',async()=>{
 const h=rendererHarness({batch:true})
 try{await h.say(command({preparedVoice:undefined}));await flush();h.state.current=false;h.segment({id:81,i:0,url:'late-fixture-segment.wav',caption:'失效段字幕。'});await flush();assert.equal(h.playCalls(),0);assert.deepEqual(h.captions,[]);assert.equal(h.receipts.some(r=>['displayed','playback-started'].includes(r[1])),false)}finally{await stopRenderer(h)}
})
test('healthy playing renderer batch segments accept their late caption updates',async()=>{
 const h=rendererHarness({batch:true})
 try{await h.say(command({preparedVoice:undefined}));await flush();h.segment({id:81,i:0,url:'fixture-playing-segment.wav'});await flush();h.audio[0].onplaying();await flush();assert.deepEqual(h.captions,['材料中的比较。']);h.segment({id:81,i:0,caption:'健康来源的迟到字幕。'});await flush();assert.deepEqual(h.captions,['材料中的比较。','健康来源的迟到字幕。']);h.audio[0].onended();await Promise.all(h.pending)}finally{await stopRenderer(h)}
})
test('playing renderer batch segments reject late captions after their source fails',async()=>{
 const h=rendererHarness({batch:true})
 try{await h.say(command({preparedVoice:undefined}));await flush();h.segment({id:81,i:0,url:'fixture-playing-segment.wav'});await flush();h.audio[0].onplaying();await flush();assert.deepEqual(h.captions,['材料中的比较。']);h.state.current=false;h.segment({id:81,i:0,caption:'来源已失效的迟到字幕。'});await flush();assert.deepEqual(h.captions,['材料中的比较。']);h.audio[0].onended();await Promise.all(h.pending)}finally{await stopRenderer(h)}
})
test('guarded Audio play submitted before source loss cannot reveal a later onplaying caption',async()=>{
 const h=rendererHarness();let run
 try{run=h.direct('尚未实际开口的合成话题。',{seq:10,preparedVoice:{url:'fixture-before-onset.wav'},sourceCurrent:()=>h.state.current,onCaption:text=>h.captions.push(text)});await flush();assert.equal(h.playCalls(),1);assert.deepEqual(h.captions,[]);h.state.current=false;h.audio[0].onplaying();await flush();assert.deepEqual(h.captions,[]);assert.equal(h.receipts.some(row=>row[1]==='playback-started'),false)}finally{await stopRenderer(h);await run}
})
test('guarded queued system speech cannot reveal a later onstart caption after source loss',async()=>{
 const h=rendererHarness(),utterances=[];let run
 h.ctx.touchLang='zh';h.ctx.SpeechSynthesisUtterance=function(text){this.text=text}
 h.ctx.speechSynthesis={cancel(){},getVoices:()=>[],speak:utterance=>utterances.push(utterance)}
 h.ctx.window.speechSynthesis=h.ctx.speechSynthesis;h.ctx.window.aura.speakReply=async()=>({fallback:true})
 try{run=h.direct('系统语音尚未开口的合成话题。',{seq:10,sourceCurrent:()=>h.state.current,onCaption:text=>h.captions.push(text)});await flush();assert.equal(utterances.length,1);assert.deepEqual(h.captions,[]);h.state.current=false;utterances[0].onstart();await flush();assert.deepEqual(h.captions,[]);assert.equal(h.receipts.some(row=>row[1]==='playback-started'),false)}finally{await stopRenderer(h);await run}
})
