'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm')
const root=path.resolve(__dirname,'..'),host=fs.readFileSync(path.join(root,'src/main/companion/index.js'),'utf8')
function extract(signature){const a=host.indexOf(signature),b=host.indexOf('\n}',a)+2;assert.ok(a>=0&&b>1);return host.slice(a,b)}
function fixture(t){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-companion-read-')),ep=require.resolve('electron'),previous=require.cache[ep]
 require.cache[ep]={id:ep,filename:ep,loaded:true,exports:{app:{getPath:()=>temp}}}
 const character=require('../src/main/companion/character'),originalBase=character.base;character.base=()=>path.join(temp,'companion')
 const memory=require('../src/main/companion/memory'),llm=require('../src/main/companion/llm'),role={id:'isolated-pet-read',persona:'Synthetic role',worldBook:[]}
 const core=path.join(temp,'assistant/memory',role.id+'.json'),pet=path.join(temp,'companion',role.id,'memory.json')
 for(const file of [core,pet])fs.mkdirSync(path.dirname(file),{recursive:true})
 fs.writeFileSync(core,JSON.stringify({facts:[],pending:[],recent:[]}));fs.writeFileSync(pet,JSON.stringify({events:[],seq:0}))
 const nativeRead=fs.readFileSync,nativeFetch=globalThis.fetch,state={fault:false,history:[],saved:[],events:[],requests:[],tools:0,lifecycle:[],onFetch:null,onTool:null,onBegin:null,onClean:null,onTts:null,onTranslate:null,tts:0,translations:0,mismatch:false}
 fs.readFileSync=function(file,...args){if(file===core&&state.fault)throw Object.assign(new Error('isolated peer failure'),{code:'EACCES'});return nativeRead.call(this,file,...args)}
 globalThis.fetch=async(url,opts)=>{
  assert.equal(String(url),'http://127.0.0.1:1/v1/chat/completions');state.requests.push(JSON.parse(opts.body));const n=state.requests.length
  if(state.onFetch)state.onFetch(n)
  const delta=state.toolResponse&&n===1?{tool_calls:[{index:0,id:'synthetic-tool',function:{name:'synthetic_action',arguments:'{}'}}]}:{content:'Controlled companion reply.'}
  const lines=[{choices:[{delta,finish_reason:null}]},{choices:[{delta:{},finish_reason:delta.tool_calls?'tool_calls':'stop'}]}]
  return new Response(lines.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n',{status:200,headers:{'content-type':'text/event-stream'}})
 }
 const empty=()=>'',noop=()=>{},config={apiBaseUrl:'http://127.0.0.1:1/v1',apiModel:'isolated-fixture',visionOn:false,desktopAwarenessOn:true,replyLang:'auto',ttsMode:'off',subLang:'off'}
 const context={memory,cfg:()=>config,character:{get:()=>role,history:()=>state.history,saveHistory:(_id,h)=>state.saved.push(JSON.parse(JSON.stringify(h)))},
  autonomyInst:null,stageInst:null,getSpeechOrchestrator:()=>({ttsRouteConfig:()=>({options:{}})}),
  require:id=>id==='./inferBus'?require('../src/main/companion/inferBus'):id==='../assistant'?{memoryObserveUser:noop,ledgerNote:noop}:id==='../../shared/speech'?require('../src/shared/speech'):id==='../petBridge'?{extractInlineAct:text=>({actions:[],text,clean:text})}:(()=>{throw Error('unused dependency '+id)})(),
  inner:{noteUser:noop,judgeUser:async()=>{},noteReply:noop},getPresence:()=> 'here',nudgeOnUser:noop,
  ctxBudget:{trimHistory:h=>h,assemble:parts=>parts.map(p=>p.text||'').join('\n')},stampChat:m=>m.content,SYSTEM_BUDGET:30000,
  userProfileText:empty,dayflow:{nowBlockOf:empty,flowBlockOf:empty},senses:{blockOf:empty},selfImage:{blockOf:empty,petActivity:()=>({})},canSeeScreen:()=>false,
  tools:{defs:()=>[{type:'function',function:{name:'synthetic_action',parameters:{type:'object',properties:{}}}}],exec:async()=>{state.tools++;if(state.onTool)await state.onTool();return 'actual synthetic action complete'}},
  AbortController,Date,genAbort:null,log:noop,
  chatLife:{begin:()=>{state.lifecycle.push('begin');if(state.onBegin)state.onBegin();return 'isolated-turn'},end:(_id,result)=>state.lifecycle.push(result)},
  presenceClaims:{clean:text=>{if(state.onClean)state.onClean(text);return text},stream:()=>({push:noop,flush:noop})},
  llm:{chatStream:args=>llm.chatStreamImpl(args)},send:(channel,payload)=>state.events.push({channel,...payload}),bcast:noop,langMismatch:()=>state.mismatch,
  screenText:{commit:noop},remote:{noteSay:noop},ttsRouteConfig:()=>({options:{}}),cardVoiceParams:()=>({}),tts:{speak:async()=>{state.tts++;if(state.onTts)await state.onTts();return 'isolated-audio'}},translateLine:async()=>{state.translations++;if(state.onTranslate)await state.onTranslate();return 'Isolated subtitle'}}
 vm.createContext(context);vm.runInContext(extract('function systemPrompt (')+'\n'+extract('async function handleMessage ('),context)
 t.after(()=>{fs.readFileSync=nativeRead;globalThis.fetch=nativeFetch;character.base=originalBase;if(previous)require.cache[ep]=previous;else delete require.cache[ep];fs.rmSync(temp,{recursive:true,force:true})})
 return{state,config,context,send:text=>context.handleMessage(role,text||'Synthetic user question'),core,pet,read:nativeRead}
}
function failed(h,{requests,tools=0,history=1,lifecycle=true}={}){
 assert.equal(h.state.requests.length,requests);assert.equal(h.state.tools,tools)
 assert.equal(h.state.history.length,history);assert.equal(h.state.saved.length,0)
 assert.equal(h.state.events.filter(e=>e.channel==='companion:done').length,0)
 const errors=h.state.events.filter(e=>e.channel==='companion:error');assert.equal(errors.length,1);assert.match(errors[0].message,/记忆账本暂不可读/);assert.equal(errors[0].partial,'')
 assert.equal(h.state.lifecycle.length,lifecycle?2:0);if(lifecycle)assert.equal(h.state.lifecycle[1],'failed')
}
test('companion cold peer read failure sends an error without history/provider mutation and recovers on retry',async t=>{
 const h=fixture(t),before=h.read(h.core);h.state.fault=true
 await assert.doesNotReject(()=>h.send());failed(h,{requests:0,history:0,lifecycle:false})
 h.state.fault=false;await h.send('Synthetic retry');assert.equal(h.state.requests.length,1);assert.equal(h.state.history.length,2)
 assert.equal(h.state.events.filter(e=>e.channel==='companion:done').length,1);assert.deepEqual(h.read(h.core),before)
})
test('companion checks the actual POST boundary after prompt preparation',async t=>{
 const h=fixture(t);h.state.onBegin=()=>{h.state.fault=true};await h.send();failed(h,{requests:0})
})
test('companion refuses a reply when the peer becomes unreadable during completion',async t=>{
 const h=fixture(t);h.state.onFetch=()=>{h.state.fault=true};await h.send();failed(h,{requests:1})
})
test('companion cannot execute a late returned tool after authority becomes unreadable',async t=>{
 const h=fixture(t);h.state.toolResponse=true;h.state.onFetch=()=>{h.state.fault=true};await h.send();failed(h,{requests:1})
})
test('companion retains one completed action and refuses the next POST after tool await failure',async t=>{
 const h=fixture(t);h.state.toolResponse=true;h.state.onTool=async()=>{await Promise.resolve();h.state.fault=true};await h.send();failed(h,{requests:1,tools:1})
})
test('companion final cleaning failure cannot commit or publish an assistant reply',async t=>{
 const h=fixture(t);h.state.onClean=text=>{if(text.includes('Controlled companion'))h.state.fault=true};await h.send();failed(h,{requests:1})
})

test('companion rechecks after audio preparation without publishing or repeating the prepared audio',async t=>{
 const h=fixture(t);h.config.ttsMode='api';h.state.onTts=async()=>{await Promise.resolve();h.state.fault=true}
 await h.send();failed(h,{requests:1});assert.equal(h.state.tts,1)
})
test('companion rechecks after subtitle preparation before saving or emitting done',async t=>{
 const h=fixture(t);h.config.subLang='ja';h.state.mismatch=true;h.state.onTranslate=async()=>{await Promise.resolve();h.state.fault=true}
 await h.send();failed(h,{requests:1});assert.equal(h.state.translations,1)
})
