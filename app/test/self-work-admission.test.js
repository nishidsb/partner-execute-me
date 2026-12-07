'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')

const active=require('../src/main/companion/activeCompanionship')
const curiosity=require('../src/main/companion/curiosity')

test('W1: healthy idle input may admit bounded self-work without claiming the user is awake',()=>{
  const input={available:true,humanIdleMs:20*60*1000}
  assert.equal(active.expressionGate({input}).why,'presence-unknown')
  assert.deepEqual(active.selfWorkGate({input}),{ok:true,why:'self-work'})
})

test('W1: self-work still yields to sleep, lock, explicit pause, chat, focus, game, and unknown input',()=>{
  const input={available:true,humanIdleMs:20*60*1000}
  const cases=[
    [{sleeping:true},'user-sleep'],
    [{locked:true},'locked'],
    [{paused:true},'paused'],
    [{busy:true},'busy'],
    [{focused:true},'focused'],
    [{game:true},'resource-busy'],
    [{input:{available:false,humanIdleMs:20*60*1000}},'input-unavailable'],
    [{input:{available:true,humanIdleMs:null}},'input-unknown']
  ]
  for(const [patch,why] of cases)assert.equal(active.selfWorkGate({input,...patch}).why,why)
})

test('W1: admitted local self-work continues with away/gone or unknown human location',()=>{
  const base={on:true,now:100000,presence:'away',displeasure:0,quiet:0,busy:false,talkedAt:0,
    countToday:999,lastAt:99999,gap:60000,localFree:true,selfWorkAllowed:true}
  assert.equal(curiosity.shouldAct(base).ok,true)
  assert.equal(curiosity.shouldAct({...base,presence:'unknown'}).ok,true)
  assert.equal(curiosity.shouldAct({...base,presence:'unknown',selfWorkAllowed:false}).why,'self-work-unavailable')
  assert.equal(curiosity.shouldAct({...base,presence:'unknown',localFree:false}).why,'away')
  assert.equal(curiosity.shouldAct({...base,presence:'gaming'}).why,'away')
  assert.equal(curiosity.shouldAct({...base,selfWorkAllowed:false}).why,'self-work-unavailable')
  assert.equal(curiosity.shouldAct({...base,localFree:false}).why,'away')
})

test('W1: away self-work can record an internal thought but never try a narration outlet',async()=>{
  const notes=[],outlets=[]
  const c=curiosity.createCuriosity({
    cfgGet:()=>({curiosityOn:true}),localFree:()=>true,
    eligibility:()=>({ok:true,why:'self-work'}),presence:()=> 'away',
    stats:()=>({countToday:999,lastAt:99999}),busy:()=>false,displeasure:()=>0,quiet:()=>0,talkedAt:()=>0,
    collect:async()=>({memory:'角色自己的旧笔记',didToday:[]}),
    ask:async()=>({act:'重读自己的旧笔记',thought:'这里还有个想法。'}),
    note:x=>notes.push(x),say:async x=>{outlets.push(x);return{displayed:true}},rand:()=>0
  })
  const result=await c.once()
  assert.equal(result.ok,true)
  assert.equal(result.spoke,false)
  assert.equal(notes.length,1)
  assert.equal(outlets.length,0)
})

test('W1: curiosity claims the shared activity slot and yields to a higher-priority activity',async()=>{
  const calls=[];let claimOk=false,collects=0,released=0
  const make=()=>curiosity.createCuriosity({
    cfgGet:()=>({curiosityOn:true}),localFree:()=>true,eligibility:()=>({ok:true}),
    presence:()=> 'away',stats:()=>({countToday:0,lastAt:0}),collect:async()=>{collects++;return{}},
    ask:async()=>({act:'翻自己的旧笔记',thought:''}),note:()=>{},
    spark:{claim:(...a)=>{calls.push(a);return{ok:claimOk,why:'busy:stage'}},release:s=>{assert.equal(s,'curiosity');released++}}
  })
  const c=make()
  assert.equal((await c.once()).why,'busy:stage')
  assert.equal(collects,0)
  claimOk=true
  assert.equal((await c.once()).ok,true)
  assert.equal(collects,1)
  assert.equal(calls[0][0],'curiosity')
  assert.equal(calls[0][1],'low')
  assert.equal(released,1)
})

test('W1: desktop material is omitted when self-work runs without current user presence',()=>{
  const raw={fg:{name:'editor',title:'private draft'},subtitle:'private screen text',memory:'own memory',didToday:[]}
  assert.deepEqual(curiosity.materialForPresence(raw,'away'),{fg:null,subtitle:'',memory:'own memory',didToday:[]})
  assert.deepEqual(curiosity.materialForPresence(raw,'here'),raw)
})

test('W1 production admission decider admits stale-but-healthy idle work while the expression gate stays presence-unknown',()=>{
  const resources={cpuLoad:0.1,gpuLoad:0.1,freeBytes:5*1024**3,ageMs:1000,resident4b:false}
  const input={available:true,humanIdleMs:20*60*1000}
  const result=active.decideSelfWorkAdmission({input,config:{curiosityOn:true},modelAdmission:decision=>active.resourceGate({...resources,...decision})})
  assert.equal(active.expressionGate({input}).why,'presence-unknown')
  assert.deepEqual(result,{ok:true,why:'free'})
})

test('W1 production admission decider maps role pause, sleep, lock, focus, chat, game and unknown input into real downstream resource admission',()=>{
  const resources={cpuLoad:0.1,gpuLoad:0.1,freeBytes:5*1024**3,ageMs:1000,resident4b:false}
  const base={input:{available:true,humanIdleMs:20*60*1000},config:{curiosityOn:true},modelAdmission:decision=>active.resourceGate({...resources,...decision})}
  const cases=[
    [{sleeping:true},'user-sleep'],
    [{locked:true},'locked'],
    [{config:{...base.config,petPaused:true}},'paused'],
    [{focused:true},'focused'],
    [{busy:true},'busy'],
    [{game:true},'resource-busy'],
    [{input:{available:false,humanIdleMs:20*60*1000}},'input-unavailable'],
    [{input:{available:true,humanIdleMs:null}},'input-unknown']
  ]
  for(const [patch,why] of cases)assert.equal(active.decideSelfWorkAdmission({...base,...patch}).why,why)
  const lowMemory={...base,modelAdmission:decision=>active.resourceGate({...resources,freeBytes:1*1024**3,...decision})}
  assert.equal(active.decideSelfWorkAdmission(lowMemory).why,'resource-busy')
})

test('W1 admission maps curiosity and writing settings to only their own activity lanes',()=>{
  const resources={cpuLoad:0.1,gpuLoad:0.1,freeBytes:5*1024**3,ageMs:1000,resident4b:false}
  const run=(taskKind,config)=>active.decideSelfWorkAdmission({
    input:{available:true,humanIdleMs:20*60*1000},taskKind,config,modelAdmission:decision=>active.resourceGate({...resources,...decision})
  })
  assert.equal(run('self-work',{curiosityOn:false}).why,'paused')
  assert.equal(run('writing',{stageOn:false}).why,'paused')
  assert.equal(run('writing',{stageOn:true,curiosityOn:false}).ok,true)
  assert.equal(run('self-work',{curiosityOn:true,stageOn:false}).ok,true)
})
test('authenticated active status exposes the writing-specific admission separately from generic self-work',()=>{
  const index=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
  assert.match(index,/writingAdmission:localSelfWorkAdmission\(\{taskKind:'writing'\}\)/)
  assert.match(index,/selfWorkAdmission:localSelfWorkAdmission\(\),writingAdmission:localSelfWorkAdmission\(\{taskKind:'writing'\}\)/)
})
test('W1: production host routes curiosity self-work separately from narration eligibility',()=>{
  const index=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
  assert.match(index,/function localSelfWorkAdmission/)
  assert.ok(index.includes("taskKind==='self-work'?localSelfWorkAdmission(ctx)"))
  assert.ok(index.includes("eligibility: () => talkFreeNow()?localSelfWorkAdmission():activeExpressionGate()"))
  assert.ok(index.includes("chat: args => talkFreeNow()?chatForTalk({...args,taskKind:'self-work'})"))
  assert.ok(index.includes('spark,\n    chat: args => talkFreeNow()?chatForTalk'))
})

test('W1: local task admission receives its immutable task class at start and during cancellation checks',async()=>{
  const calls=[];let sentBody=null
  const bus={run:async(_kind,fn)=>fn(),setBackgroundStopUnknown:()=>{}}
  const task=require('../src/main/companion/localTalkTask').create({
    bus,admission:ctx=>{calls.push(ctx);return{ok:true}},route:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'qwen3.5:4b'}),
    fetchImpl:async(_url,opts)=>{sentBody=JSON.parse(opts.body);return{ok:true,body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"自有想法"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));c.close()}})}}
  })
  const result=await task.run({taskKind:'self-work',messages:[]})
  assert.ok(calls.length>=2)
  assert.ok(calls.every(x=>x.taskKind==='self-work'))
  assert.equal(result.content,'自有想法')
  assert.equal(sentBody.max_tokens,400)
  assert.equal(sentBody.reasoning_effort,'none')
})
