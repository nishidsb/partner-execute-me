'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const src = process.env.INTERACTION_TEST_SRC || path.join(__dirname, '../src')
const imp = p => import(pathToFileURL(path.join(src, 'assistant/core', p)))
const facts = require(path.join(src, 'main/companion/touchFacts.js'))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-i20-'))
test.after(() => fs.rmSync(temp, {recursive:true,force:true}))
let id=0
async function session(responder) {
  const cfg=await imp('config.js');cfg.initDataDir(temp);cfg.getConfig().provider={type:'mock',model:'mock'};cfg.getConfig().languageGuard=false
  const mod=await imp('core/session.js')
  const s=new mod.Session({id:'i20-'+(++id),name:'Fixture',persona:'',worldInfo:[]})
  const requests=[]
  s.provider.chat=async opts=>{requests.push(structuredClone({messages:opts.messages,tools:opts.tools}));return responder(requests.length,opts)}
  return {s,requests,mod}
}
const text = content => ({content,toolCalls:[]})
test('I01 production Session: next turns reread, tool/completion requests freeze same facts, role passed',async()=>{
  const ws=path.join(temp,'touch');const t=Date.now()
  facts.noteFact(ws,{eventId:'p',part:'palm',side:'left',ts:t})
  let reads=0,role=''
  const {s,requests,mod}=await session(n=>n===1?{content:'',toolCalls:[{id:'calc1',name:'calc',arguments:'{"expression":"1+1"}'}]}:text(n===2?'':'已经看到了。'))
  mod.setLifeBlocks(r=>{reads++;role=r;return {touchFacts:facts.block(ws,{now:t+2000})}})
  const delivered=await s.send('刚才碰了哪里？',{onTool:()=>facts.noteFact(ws,{eventId:'c',part:'calf',side:'right',ts:t+1000})})
  assert.equal(reads,1);assert.equal(role,s.role.id)
  assert.equal(requests.length,3)
  assert.ok(requests.every(r=>r.messages[0].content.includes('左手')))
  assert.ok(requests.every(r=>!r.messages[0].content.includes('右小腿')))
  assert.equal(requests[2].tools.length,0)
  assert.match(delivered.diagnostics.touchFactsSnapshot,/左手/)
  assert.doesNotMatch(delivered.diagnostics.touchFactsSnapshot,/右小腿/)
  assert.ok(delivered.diagnostics.requestFacts.every(r=>r.touchFactsPresent))
  await s.send('聊完了，再问刚才的触点。')
  assert.equal(reads,2);assert.match(requests.at(-1).messages[0].content,/右小腿/)
  mod.setLifeBlocks(null)
})
test('I01 46 events including 17 chest: exact aggregate, eviction dedup and latest segment boundary',()=>{
  const ws=path.join(temp,'46'),now=Date.now()
  for(let i=0;i<46;i++)facts.noteFact(ws,{eventId:'seq'+i,ts:now+i*100,part:i<17?'chest':'arm',side:i<17?'unknown':'left',source:'fixture-independent'})
  assert.equal(facts.recent(ws,{now:now+5000}).length,40)
  assert.equal(facts.noteFact(ws,{eventId:'seq0',part:'chest',ts:now+5000}),false)
  const b=facts.block(ws,{now:now+5000});assert.match(b,/准确总计46次/);assert.match(b,/胸 17次/);assert.match(b,/前6笔已汇总/)
  facts.noteFact(ws,{eventId:'new',part:'calf',side:'right',ts:now+100000})
  const latest=facts.block(ws,{now:now+100001});assert.match(latest,/准确总计1次/);assert.doesNotMatch(latest,/胸|左手臂/)
  assert.equal(facts.block(path.join(temp,'other-role'),{now}), '')
  assert.equal(facts.block(ws,{now:now+1900001}), '')
})
test('I01 group expiry cannot revive an unexpired detail tail; playback failures keep facts',()=>{
  const ws=path.join(temp,'expiry'),now=Date.now()
  facts.noteFact(ws,{eventId:'a',part:'arm',side:'unknown',ts:now})
  facts.noteFact(ws,{eventId:'b',part:'chest',source:'spine-bb',uncertain:true,ts:now+50000})
  facts.markPlayed(ws,'b',{played:false,why:'missing-animation'})
  assert.match(facts.block(ws,{now:now+51000}),/胸/)
  assert.match(facts.block(ws,{now:now+51000}),/BB近似命中/)
  assert.equal(facts.block(ws,{now:now+1800001}), '')
})
for(const [name,initial,expected] of [
  ['raw-empty',text(''),'raw-empty'],['reasoning-only',{...text(''),reasoning:'PRIVATE_REASON'},'reasoning-only'],
  ['protocol-only',text('⟦act:挥手⟧'),'protocol-only'],['bare action',text('[wave]'),'protocol-only'],
  ['stream-error',{...text(''),transport:{readError:true,ended:'stream-error'}},'stream-interrupted'],
  ['invalid-json',{...text(''),transport:{parseErrors:1,sawDone:true}},'invalid-stream']
])test('I03 '+name+' once-only safe completion',async()=>{
  const {s,requests}=await session(n=>n===1?initial:text('可以交付的正文。'))
  const r=await s.send('原问题');assert.equal(r.content,'可以交付的正文。');assert.equal(requests.length,2)
  assert.equal(requests[1].tools.length,0);assert.ok(requests[1].messages.some(m=>m.content==='原问题'))
  assert.equal(r.diagnostics.initialReason,expected)
  assert.equal(s.history.filter(m=>m.role==='assistant'&&!m.toolCalls).length,1)
  assert.ok(!JSON.stringify(r.diagnostics).includes('PRIVATE_REASON'))
})
test('I03 only tools: execute side effect once and complete with results, never rerun',async()=>{
  const registry=await imp('tools/registry.js');let effects=0
  registry.register({name:'i20_effect',description:'fixture',parameters:{type:'object',properties:{}},exec:async()=>{effects++;return 'effect-succeeded'}})
  const {s,requests}=await session(n=>n===1?{content:'',toolCalls:[{id:'e1',name:'i20_effect',arguments:'{}'}]}:n===2?text(''):text('动作已经完成。'))
  try{const r=await s.send('执行一次');assert.equal(effects,1);assert.equal(requests.length,3);assert.equal(requests[2].tools.length,0);assert.match(JSON.stringify(requests[2].messages),/effect-succeeded/);assert.equal(r.diagnostics.initialReason,'tools-only')}finally{registry.unregister('i20_effect')}
})
test('I03 repeat emptiness visibly fails and leaves no blank assistant history',async()=>{
  const {s,requests}=await session(()=>text(''))
  const r=await s.send('原问题');assert.equal(requests.length,2);assert.equal(r.delivery.status,'failed');assert.equal(r.content,'')
  assert.ok(!s.history.some(m=>m.role==='assistant'&&!m.toolCalls));assert.ok(r.turnId)
})
test('I03 fully filtered text and provider content_filter never bypass filter via completion',async()=>{
  for(const filtered of [false,true]){
    const {s,requests}=await session(()=>filtered?text('不应展示的原句。'):{...text(''),transport:{sawFinish:true,finishReason:'content_filter'}})
    const r=await s.send('原问题',{outputFilter:filtered?()=> '':t=>t})
    assert.equal(requests.length,1);assert.equal(r.delivery.reason,'filtered-empty');assert.equal(r.content,'')
  }
})
test('I03 intentional voice listen, ordinary text, retained partial text need no completion',async()=>{
  for(const [raw,opts,status] of [[text('<listen>'),{allowListen:true},'silent'],[text('正常正文'),{},'delivered'],[{...text('可保留正文'),transport:{readError:true,ended:'stream-error'}},{},'delivered']]){
    const {s,requests}=await session(()=>raw);const r=await s.send('原问题',opts)
    assert.equal(requests.length,1);assert.equal(r.delivery.status,status);assert.equal(r.content,raw.content)
  }
})
async function stream(parts,fail=false){
  const old=global.fetch;let i=0
  global.fetch=async()=>({ok:true,body:{getReader:()=>({read:async()=>{if(i<parts.length){const p=parts[i++];return {done:false,value:typeof p==='string'?new TextEncoder().encode(p):p}}if(fail)throw new Error('fixture broken stream');return {done:true}}})}})
  try{const {chat}=await imp('models/openaiCompat.js');let delta='';const r=await chat({baseUrl:'https://fixture.invalid',model:'fixture',messages:[],onDelta:t=>{delta+=t}});return {...r,delta}}finally{global.fetch=old}
}
test('I03 real SSE receive callback consumes UTF-8 split and EOF tail without newline',async()=>{
  const bytes=new TextEncoder().encode('data: {"choices":[{"delta":{"content":"尾帧"},"finish_reason":"stop"}]}')
  const split=bytes.indexOf(0xe5)+1
  const r=await stream([bytes.slice(0,split),bytes.slice(split)])
  assert.equal(r.content,'尾帧');assert.equal(r.delta,'尾帧');assert.equal(r.transport.sawFinish,true);assert.equal(r.transport.sawDone,false)
})
test('I03 malformed/truncated streams retain partial text but cannot execute partial tools',async()=>{
  const r=await stream(['data: {"choices":[{"delta":{"content":"保留","tool_calls":[{"index":0,"id":"x","function":{"name":"danger","arguments":"{}"}}]}}]}\n','data: {bad}\n'],true)
  assert.equal(r.content,'保留');assert.equal(r.toolCalls.length,0);assert.equal(r.transport.parseErrors,1);assert.equal(r.transport.readError,true)
})
test('I03 complete tail arriving just before reader error is retained without tools',async()=>{
  const r=await stream(['data: {"choices":[{"delta":{"content":"完整尾正文"},"finish_reason":"stop"}]}'],true)
  assert.equal(r.content,'完整尾正文');assert.equal(r.delta,'完整尾正文');assert.equal(r.transport.readError,true);assert.equal(r.toolCalls.length,0)
})
test('I03 production overlay completion callback: blank failure never reaches voice; subtitle fallback and listen',()=>{
  const source=fs.readFileSync(path.join(src,'renderer/overlay/pet.js'),'utf8')
  const a=source.indexOf('window.aura.onAssistantDone('),b=source.indexOf('window.aura.onAssistantError(',a)
  let callback;const voices=[],bubbles=[],statuses=[],captions=[]
  const helper=require('../src/shared/reply-delivery')
  const ctx={window:{aura:{onAssistantDone:fn=>{callback=fn}},replyDelivery:helper},speechPlanController:null,asstSeq:null,generating:true,statusClear:()=>{},statusSet:(...a)=>statuses.push(a),bubbleShow:t=>bubbles.push(t),bubbleHoldVoice:(t,opts)=>{voices.push(t);captions.push(opts.display)},petHosted:true}
  vm.runInNewContext(source.slice(a,b),ctx)
  callback({content:'',display:''});assert.equal(voices.length,0);assert.equal(bubbles.length,0);assert.equal(statuses.length,1)
  callback({content:'正常台词',display:''});assert.deepEqual(voices,['正常台词']);assert.deepEqual(captions,['正常台词']);assert.deepEqual(bubbles,[], 'completion prepares speech without showing an unspoken reply')
  callback({content:'こんにちは',display:'你好'});assert.deepEqual(voices,['正常台词','こんにちは']);assert.deepEqual(captions,['正常台词','你好']);assert.deepEqual(bubbles,[], 'complete subtitles are retained for the single-segment opening callback')
  callback({content:'<listen>',silent:true});assert.equal(voices.length,2)
  assert.equal(helper.subtitle('正常台词','⟦act:挥手⟧'),'正常台词')
})
test('I01 actual onTapHook persists fact before failing feedback and excludes transparent misses',()=>{
  const source=fs.readFileSync(path.join(src,'renderer/overlay/pet.js'),'utf8')
  const a=source.indexOf('onTapHook = (cssX, cssY) => {'),b=source.indexOf('    spineLoadGen++',a)
  let hit={part:'calf',side:'right',label:'fixture'},reports=[]
  const ctx={screenToSkeletonWorld:()=>({x:1,y:2}),window:{RyzaSpineParts:{deriveRegions:()=>[],hitTest:()=>hit},RyzaTouchReactions:{resolve:()=>({kind:'suppress'})},aura:{petTap:f=>reports.push(f)}},SPINE:{Vector2:class{}},skeleton:{getBounds:()=>{}},hitDebug:false,anims:[],petHosted:true,spineLoadGen:1,playTouchMotion:()=>{throw Error('fixture play failed')},legacyKeyOf:()=>'',speakTouch:()=>{},console:{warn:()=>{}}}
  vm.createContext(ctx);vm.runInContext(source.slice(a,b),ctx)
  ctx.onTapHook(1,2);assert.equal(reports.length,1);assert.equal(reports[0].side,'right')
  hit=null;ctx.onTapHook(1,2);assert.equal(reports.length,1)
})
