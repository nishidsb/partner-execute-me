'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {createChatter}=require('../src/main/companion/chatter')

function harness({materialAtStart=false}={}){
 let now=new Date(2026,10,27,12).getTime(),completed=false,chatter,accepted=null,delivered=[]
 const timers=[]
 const id='activity:done:project-7'
 const candidate={id,candidateId:id,block:'我刚完成了自己的笔记。',returnCandidate:{id}}
 const topicMaterial=()=>materialAtStart||completed?candidate:{block:'一条已有来源的笔记线索',category:'own-work'}
 chatter=createChatter({
  now:()=>now,rand:()=>0.5,
  setTimeout:(fn,ms)=>{const h={fn,ms,cancelled:false,unref(){}};timers.push(h);return h},
  clearTimeout:h=>{if(h)h.cancelled=true},
  free:()=>true,cfgGet:()=>({chatterVoiceOn:false}),state:()=>({lastTalkAt:0,quiet:0}),
  presence:()=> 'here',eligibility:()=>({ok:true,why:'free'}),
  topicMaterial,
  chat:async()=>{completed=true;accepted=chatter.poke(id);return{content:'我刚把这份笔记整理好，开头那段比我想的顺。'}},
  say:async()=>({displayed:true,speechRequested:false}),
  onDelivered:d=>delivered.push(d)
 })
 return{chatter,timers,id,advance:ms=>{now+=ms},accepted:()=>accepted,delivered}
}

test('活动在闲聊生成中完成时，当前轮结束后优先重新检查回返候选',async()=>{
 const h=harness();h.chatter.start();h.advance(75_000)
 try{
  await h.chatter._tick()
  assert.equal(h.accepted(),true,'the completion wake must be accepted while deciding')
  const scheduled=h.timers.filter(x=>!x.cancelled)
  assert.equal(scheduled.length,1)
  assert.ok(scheduled[0].ms<=90_000,`queued completion retry should be prompt, got ${scheduled[0].ms}ms`)
  assert.equal(h.delivered.length,1)
  assert.notEqual(h.delivered[0].candidateId,h.id,'a completion arriving after this turn began was not falsely consumed')
 }finally{h.chatter.stop()}
})

test('若当前轮已经送达同一完成候选，排队唤醒会被抵消，不制造紧接的重复闲聊',async()=>{
 const h=harness({materialAtStart:true});h.chatter.start();h.advance(75_000)
 try{
  await h.chatter._tick()
  assert.equal(h.accepted(),true)
  assert.equal(h.delivered.length,1)
  assert.equal(h.delivered[0].candidateId,h.id)
  const scheduled=h.timers.filter(x=>!x.cancelled)
  assert.equal(scheduled.length,1)
  assert.ok(scheduled[0].ms>90_000,`delivered candidate must not schedule a duplicate return, got ${scheduled[0].ms}ms`)
 }finally{h.chatter.stop()}
})
