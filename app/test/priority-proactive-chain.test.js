'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')
const chatter=require('../src/main/companion/chatter'),rhythm=require('../src/main/companion/rhythm'),delivery=require('../src/main/companion/expressionDelivery'),active=require('../src/main/companion/activeCompanionship')
const evidence=row=>{if(process.env.RYZA_PRIORITY_EVIDENCE)fs.appendFileSync(process.env.RYZA_PRIORITY_EVIDENCE,JSON.stringify(row)+'\n')}
test('priority idle local chain opens grounded topics despite exhausted counters and persisted schedules; every gate/outlet has a metadata trace',async()=>{
 const time=new Date(2026,10,26,12).getTime(),dt=new Date(time),dayKey=dt.getFullYear()+'-'+(dt.getMonth()+1)+'-'+dt.getDate()
 const beat=rhythm.createRhythm({now:()=>time,awake:()=>true,cfgGet:()=>({proactivePerHour:1}),persist:{load:()=>({dayKey,dayCount:99999,lastAt:time,nextAt:time+86400000,freeNextAt:time+86400000,stamps:Array(1000).fill(time)})}})
 let gate={ok:true},material={block:'受控自身作品已保存，结尾尚未讨论',category:'own-work'},answer='自己的稿子写好了，你想先看哪一段？',outlet={displayed:true},models=0,exits=0
 const audit=delivery.create(),c=chatter.createChatter({now:()=>time,free:()=>true,state:()=>({}),presence:()=> 'here',cfgGet:()=>({chatterDailyMax:1,chatterVoiceOn:false}),
  topicMaterial:()=>material,eligibility:()=>gate,rhythm:beat,audit:e=>audit.record(e),chat:async()=>{models++;return{content:answer}},say:async()=>{exits++;return outlet}})
 c.start();try{
  for(const reason of ['presence-unknown','user-sleep','explicit-quiet','focused','busy','resource-busy']){gate={ok:false,why:reason};await c._tick();assert.equal(models,0);evidence({case:'proactive-gate',reason,modelRequests:0,outletAttempts:0})}
  gate={ok:true};material='';await c._tick();assert.equal(models,0,'no reliable material never calls the model')
  material={block:'受控自身作品已保存，结尾尚未讨论',category:'own-work'}
  answer='[沉默]';await c._tick();assert.equal(models,1);assert.equal(exits,0)
  answer='自己的稿子写好了，你想先看哪一段？';outlet={displayed:false};await c._tick();assert.equal(c.status().count,0)
  outlet={speechRequested:true};await c._tick();assert.equal(c.status().count,0,'requesting audio is not proof of a displayed or played line')
  outlet={displayed:true};await c._tick();assert.equal(c.status().count,1)
  const rows=audit.status().events;assert.ok(rows.every(row=>row.traceId),'all suppressed/generated/material/outlet records share bounded trace ids')
  for(const reason of ['presence-unknown','user-sleep','explicit-quiet','focused','busy','resource-busy','no-material','outlet-failed'])assert.ok(rows.some(r=>r.reason===reason),reason)
  assert.ok(rows.some(r=>r.material==='own-work'));assert.ok(rows.some(r=>r.phase==='displayed'))
  assert.ok(!JSON.stringify(rows).includes('稿子'));assert.ok(!JSON.stringify(rows).includes('结尾'))
  evidence({case:'proactive-chain',modelRequests:models,outletAttempts:exits,confirmedDelivered:c.status().count,events:rows})
 }finally{c.stop()}
})
test('priority reliable browser/editor return permits one decision; game/high load, sleep, focus and unknown input still defer',()=>{
 for(const scenario of ['browser','editor','game-return']){
  const expression=active.expressionGate({input:{available:true,humanIdleMs:1000}})
  assert.equal(active.resourceGate({expression,cpuLoad:.1,gpuLoad:.1,freeBytes:8*1024**3,ageMs:1000}).ok,true,scenario)
 }
 const ready={cpuLoad:.1,gpuLoad:.1,freeBytes:8*1024**3,ageMs:1000}
 assert.equal(active.resourceGate({...ready,game:true}).why,'resource-busy')
 assert.equal(active.resourceGate({...ready,cpuLoad:.9}).why,'resource-busy')
 assert.equal(active.expressionGate({input:{available:false}}).why,'presence-unknown')
 assert.equal(active.expressionGate({input:{available:true,humanIdleMs:0},sleeping:true}).why,'user-sleep')
})
test('priority production prepared lane cannot bypass resources; repeat remains suppressed without being delivered',async()=>{
 const source=fs.readFileSync(require.resolve('../src/main/companion/index.js'),'utf8')
 const prepared=source.slice(source.indexOf('    prepared: () => {'),source.indexOf('    onDelivered: delivery =>'))
 assert.ok(prepared.indexOf('if(!localTalkAdmission().ok)return null')<prepared.indexOf('expression.due('))
 const audit=delivery.create();let exits=0
 const text='自己的草稿已经核对完毕。',c=chatter.createChatter({now:()=>new Date(2026,10,26,12).getTime(),free:()=>true,presence:()=> 'here',state:()=>({}),topicMaterial:()=> '受控草稿记录',chat:async()=>({content:text}),recentVoices:()=>[text],audit:e=>audit.record(e),say:async()=>{exits++;return{displayed:true}}})
 c.start();try{await c._tick();assert.equal(exits,0);assert.equal(c.status().count,0);assert.ok(audit.status().events.some(e=>e.reason==='repeat'))}finally{c.stop()}
})
test('priority bounded contact session permits a grounded share while its prompt admits the user may be away',async()=>{
 const host=fs.readFileSync(require.resolve('../src/main/companion/index.js'),'utf8')
 const chatterHost=host.slice(host.indexOf('function getChatter ()'),host.indexOf('function curiosityMaterial ('))
 assert.match(chatterHost,/presence: chatterPresenceState/,'real chatter must receive the contact projection')
 const watchHost=host.slice(host.indexOf('function getWatch'),host.indexOf('function duePlanBlock'))
 assert.doesNotMatch(watchHost,/presence: chatterPresenceState/,'contact window is not screen-observation evidence')
 const now=new Date(2026,10,28,12).getTime(),session={active:true,until:now+60000,source:'recent-user-contact'}
 const gate=active.expressionGate({input:{available:true,humanIdleMs:6*60*1000},session,now})
 const requests=[];let exits=0
 const c=chatter.createChatter({now:()=>now,free:()=>true,state:()=>({lastTalkAt:0}),presence:()=> 'session',cfgGet:()=>({chatterVoiceOn:false}),
  topicMaterial:()=>({block:'有来源的自身草稿记录',category:'own-work'}),eligibility:()=>gate,
  rhythm:{askFree:()=>({ok:true}),note:()=>{}},chat:async args=>{requests.push(args);return{content:'这页的段落我还想再看一遍。'}},
  say:async()=>{exits++;return{displayed:true}}})
 c.start();try{await c._tick();assert.equal(requests.length,1);assert.equal(exits,1)
  const prompt=requests[0].messages.map(m=>m.content).join('\n');assert.match(prompt,/近期有过桌面互动；没有证据证明他现在仍在屏幕旁/)
  assert.doesNotMatch(prompt,/最近有本机交互证据/)
 }finally{c.stop()}
})
