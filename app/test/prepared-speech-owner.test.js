'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url')
const bridge=require('../src/main/petBridge'),source=fs.readFileSync(path.join(__dirname,'../src/main/companion/speechOrchestrator.js'),'utf8')
function fn(name){
  const m=new RegExp('^([ ]*)(?:async )?function '+name+' \\(', 'm').exec(source)
  assert.ok(m, name)
  const close='\n'+(m[1]||'')+'}'
  return source.slice(m.index,source.indexOf(close,m.index)+close.length)
}
function fixture(){
 let cmd,scope='a';const invalidations=[]
 bridge.setContinuity({outputContext:()=>scope,userSleepActive:()=>false});bridge.attach({bcast:(c,p)=>{if(c==='pet:cmd')cmd=p}})
 const sender=new EventEmitter();sender.id=123;sender.getURL=()=>pathToFileURL(path.resolve(__dirname,'../src/renderer/overlay/index.html')).href
 const context=vm.createContext({require:()=>bridge,getPetBridge:()=>bridge,ttsLocal:{cancelPending:()=>{}},ttsTiming:{cancel:()=>{}},getNarrationPreparation:()=>context.narrationPreparation,bcast:()=>{},invalidations})
 vm.runInContext(`var narrationPreparation={invalidate:r=>invalidations.push(r)};let speakOwner=null,speakRunSeq=0,speakAbortCtl=null,speechSessions=null;const imSpeechRuns=new Map(),speechOwnerSources=new WeakSet();
 ${['captureSpeechOwner','capturePreparedSpeechOwner','cancelSpeech'].map(fn).join('\n')}
 globalThis.host={bind:capturePreparedSpeechOwner,cancel:cancelSpeech,owner:()=>speakOwner,setParent:(e,id)=>{speakOwner=captureSpeechOwner(e,id)}}`,context)
 return{host:context.host,sender,invalidations,cmd:()=>cmd,
  say:()=>bridge.preparedSay({script:'次の話。',speech:true},{url:'prepared.wav'}),
  payload:(requestId='prepared-id')=>({...cmd,phase:'speech-requested',requestId}),
  scope:v=>{scope=v},close:()=>{if(cmd)bridge.voiceDone({seq:cmd.seq,interrupted:true,reason:'interrupt'});bridge.attach({});bridge.setContinuity(null)}}
}
test('prepared handoff binds its own renderer request after cancellation of the parent owner',async()=>{
 const h=fixture();try{
  h.host.setParent({sender:h.sender},'parent-id');assert.equal(h.host.cancel('parent-finished',{senderId:123,requestId:'parent-id'}),true)
  await h.say();assert.equal(h.host.bind({sender:h.sender},h.payload()),true);assert.equal(h.host.owner().requestId,'prepared-id')
  assert.equal(h.host.cancel('old-parent',{senderId:123,requestId:'parent-id'}),false)
  assert.equal(h.host.cancel('prepared-interrupt',{senderId:123,requestId:'prepared-id'}),true);assert.equal(h.invalidations.at(-1),'prepared-interrupt')
 }finally{h.close()}
})
for(const lifecycle of ['destroyed','render-process-gone','did-start-navigation'])test('prepared renderer '+lifecycle+' immediately revokes the next preparation',async()=>{
 const h=fixture();try{
  await h.say();assert.equal(h.host.bind({sender:h.sender},h.payload()),true)
  if(lifecycle==='did-start-navigation')h.sender.emit(lifecycle,{},'file:///reload',false,true);else h.sender.emit(lifecycle)
  assert.equal(h.invalidations.length,1);assert.equal(h.host.owner(),null)
 }finally{h.close()}
})
test('prepared owner rejects wrong keys, stale scope, request rebinding and untrusted surfaces',async()=>{
 const h=fixture();try{
  await h.say();assert.equal(h.host.bind({sender:h.sender},{...h.payload(),deliveryKey:'wrong'}),false)
  const other=new EventEmitter();other.id=456;other.getURL=()=> 'https://example.com/'
  assert.equal(h.host.bind({sender:other},h.payload()),false)
  assert.equal(h.host.bind({sender:h.sender},h.payload()),true)
  assert.equal(h.host.bind({sender:h.sender},h.payload('different-id')),false);assert.equal(h.host.owner().requestId,'prepared-id')
  h.scope('b');assert.equal(h.host.bind({sender:h.sender},h.payload()),false)
 }finally{h.close()}
})
test('ordinary say cannot masquerade as an internally prepared owner',async()=>{
 const h=fixture();try{
  await bridge.invoke('pet_say',{script:'普通の話。',speech:true,preparedVoice:{url:'untrusted.wav'}})
  assert.equal(h.cmd().preparedVoice,undefined);assert.equal(h.host.bind({sender:h.sender},h.payload()),false);assert.equal(h.host.owner(),null)
 }finally{h.close()}
})
