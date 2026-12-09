'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),c=require('../src/main/companion/chatter')
test('AC08 local model may open one grounded topic; silence is legitimate and does not create waiting or quota',async()=>{
 const prompts=[],said=[];let answer='那篇自己的小稿写完了，你喜欢哪一个结尾？'
 const chatter=c.createChatter({now:()=>new Date(2026,10,26,12).getTime(),free:()=>true,cfgGet:()=>({chatterDailyMax:1,chatterVoiceDailyMax:1}),state:()=>({}),presence:()=> 'here',topicMaterial:()=> '自己的草稿已经完成，正在比较两个实际结尾。',
  chat:async args=>{prompts.push(args.messages.map(m=>m.content).join('\n'));return{content:answer}},say:async t=>{said.push(t);return{displayed:true}}})
 chatter.start();try{await chatter._tick();assert.equal(said.length,1);assert.ok(prompts[0].includes('自然开启一个相关话题'));assert.ok(!prompts[0].includes('绝不提问'))
 answer='[沉默]';await chatter._tick();assert.equal(said.length,1)}finally{chatter.stop()}
})

test('AC08 durable proactive preference reaches grounded topic choice in the chatter provider request',async()=>{
 const prompts=[],said=[],topic='自己的草稿已经完成，正在比较两个实际结尾。',now=()=>new Date(2026,10,26,12).getTime()
 const chatter=c.createChatter({now,free:()=>true,cfgGet:()=>({}),state:()=>({lastTalkAt:now()-2*60*60*1000}),presence:()=> 'here',topicMaterial:()=>topic,
  proactivePreference:()=>({level:'more'}),
  chat:async args=>{prompts.push(args.messages.map(m=>m.content).join('\n'));return{content:'那篇自己的小稿写完了，你喜欢哪一个结尾？'}},say:async t=>{said.push(t);return{displayed:true}}})
 chatter.start();try{await chatter._tick();assert.equal(said.length,1);assert.ok(prompts[0].includes(topic));assert.match(prompts[0],/他希望你更主动分享/)
  const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
  assert.match(source,/proactivePreference:\s*\(\)\s*=>\s*\{[\s\S]*?allows\(curWsDir, 'proactive'/)
 }finally{chatter.stop()}
})

test('AC08 durable proactive preference changes free chatter wake-up cadence without removing variation',()=>{
 const waitFor=level=>c.createChatter({free:()=>true,rand:()=>0.5,proactivePreference:()=>({level,mult:level==='more'?0.6:level==='less'?2.5:1})})._nextWait()
 const normal=waitFor('normal'),more=waitFor('more'),less=waitFor('less')
 assert.equal(normal,270000)
 assert.equal(more,162000,'more sharing should make grounded decisions happen sooner')
 assert.equal(less,675000,'less sharing should leave more room between decisions')
 assert.ok(more<normal&&normal<less)
})

test('AC08 proactive cadence remains bounded and a more preference can still choose silence',async()=>{
 const lower=c.createChatter({free:()=>true,rand:()=>0,proactivePreference:()=>({level:'more',mult:0.6})})._nextWait()
 const upper=c.createChatter({free:()=>true,rand:()=>0.999,proactivePreference:()=>({level:'less',mult:2.5})})._nextWait()
 assert.equal(lower,30000)
 assert.equal(upper,15*60*1000)

 const said=[]
 const chatter=c.createChatter({now:()=>new Date(2026,10,26,12).getTime(),free:()=>true,cfgGet:()=>({}),state:()=>({}),presence:()=> 'here',
  topicMaterial:()=>({block:'自己的草稿确实完成了，结尾有两个实际版本。',category:'own-work'}),
  proactivePreference:()=>({level:'more',mult:0.6}),chat:async()=>({content:'[沉默]'}),say:async t=>{said.push(t);return{displayed:true}}})
 chatter.start();try{await chatter._tick();assert.deepEqual(said,[])}finally{chatter.stop()}
})

test('AC08 proactive-more preference cannot manufacture a topic when no grounded material exists',async()=>{
 const now=()=>new Date(2026,10,26,12).getTime();let calls=0
 const chatter=c.createChatter({now,free:()=>true,cfgGet:()=>({}),state:()=>({lastTalkAt:now()-2*60*60*1000}),presence:()=> 'here',topicMaterial:()=>'',
  proactivePreference:()=>({level:'more'}),chat:async()=>{calls++;return{content:'凭空编一个话题'}},say:async()=>({displayed:true})})
 chatter.start();try{await chatter._tick();assert.equal(calls,0)}finally{chatter.stop()}
})

test('AC08 inner life can initiate a grounded share without a screen or project cue',async()=>{
 const prompts=[],said=[],now=()=>new Date(2026,10,26,12).getTime()
 const chatter=c.createChatter({now,free:()=>true,cfgGet:()=>({}),state:()=>({lastTalkAt:now()-2*60*60*1000}),presence:()=> 'here',topicMaterial:()=>'',
  urge:()=> '闲着，没什么正经事。时间过得有点慢，你有点想找点新鲜的，也有点想有人搭句话——但又不是非说不可。',
  chat:async args=>{prompts.push(args.messages.map(m=>m.content).join('\n'));return{content:'有点闲，刚好想跟你说句话。'}},say:async t=>{said.push(t);return{displayed:true}}})
 chatter.start();try{await chatter._tick();assert.equal(said.length,1);assert.equal(prompts.length,1);assert.match(prompts[0],/心里那股劲/);assert.match(prompts[0],/想有人搭句话/)}finally{chatter.stop()}
})

test('AC08 current preoccupation can initiate a share while an activity is not visible',async()=>{
 let calls=0
 const now=()=>new Date(2026,10,26,12).getTime()
 const chatter=c.createChatter({now,free:()=>true,cfgGet:()=>({}),state:()=>({lastTalkAt:now()-2*60*60*1000}),presence:()=> 'here',topicMaterial:()=>'',
  preocc:()=> '【你此刻心里正惦记的事】\n· 这件事还没收尾，心里挂着',
  chat:async()=>{calls++;return{content:'那件没收尾的事还挂在心里，我想先跟你说一声。'}},say:async()=>({displayed:true})})
 chatter.start();try{await chatter._tick();assert.equal(calls,1)}finally{chatter.stop()}
})
test('AC08 curiosity no longer inherits its old eight-per-day or cloud rhythm caps; failed display is not spoken',async()=>{
 const m=require('../src/main/companion/curiosity');let free=0,cloud=0
 const c=m.createCuriosity({localFree:()=>true,stats:()=>({countToday:999,lastAt:0}),presence:()=> 'here',talkedAt:()=>0,ask:async()=>({act:'重读自己的小稿',thought:'这一段的结尾还想再换个角度。'}),rand:()=>0,
  collect:async()=>({memory:'真实写作记录'}),say:async()=>({displayed:false}),rhythm:{askFree:()=>{free++;return{ok:true}},ask:()=>{cloud++;return{ok:false}}}})
 const r=await c.once();assert.equal(r.ok,true);assert.equal(r.spoke,false);assert.equal(free,1);assert.equal(cloud,0)
})
test('AC08 residual per-activity/day caps do not gate local free; cloud mode remains bounded',()=>{
 const src=fs.readFileSync(path.join(__dirname,'../src/main/companion/stageRunner.js'),'utf8')
 assert.match(src,/!localFree\(\).*st\.today >= DAILY_MAX/);assert.match(src,/!localFree\(\).*ctx\.said >= SAY_MAX/)
 const exp=require('../src/main/companion/expression');assert.ok(exp.due)
})
