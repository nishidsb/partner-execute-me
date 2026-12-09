'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const presence = require('../src/main/companion/presence')
const missing = require('../src/main/companion/missing')
const game = require('../src/main/gameAuto')
const nudge = require('../src/main/companion/idleNudge')
const M = 60000
const T = new Date('2026-11-20T01:29:00+08:00').getTime()
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const inputSource = require('../src/main/inputSource')
const sleepPolicy = require('../src/main/companion/sleepPolicy')
const expression = require('../src/main/companion/expression')
const returnEvents = require('../src/main/companion/returnEvents')
function world () {
  let t = T, mono = 0, sleep = {}
  const source = inputSource.create({ now: () => t, mono: () => mono, instanceId: 'test-instance' })
  source.accept({ type: 'ready', instanceId: 'worker' })
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'overnight-'))
  const p = presence.createPresence({ now: () => t, inputFacts: source.snapshot, sleepState: () => sleep,
    idleSec: () => source.snapshot().humanIdleMs == null ? -1 : source.snapshot().humanIdleMs / 1000 })
  p.setContext({ dir: ws, roleId: 'test-role' }); expression.setWsDir(() => ws)
  const returned = [], left = []
  const missing = returnEvents.create({ now: () => t, getFacts: p.get, onLeave: e=>left.push(e), onBack: e=>{returned.push(e);returnEvents.raiseBack(expression,e)} })
  return { ws,p,source,missing,left,returned, get t(){return t}, get sleep(){return sleep},
    advance (ms) { t+=ms; mono+=ms; source.accept({type:'heartbeat',instanceId:'worker'}) },
    input (injected=false,tag=0) { source.accept({type:'input',instanceId:'worker',at:t,injected,tag,device:'mouse'}) },
    bedtime () { sleep=nudge.onSleepDeclared(sleep,t);sleep.sleepEvent={id:'sleep-1',at:t} },
    awake () { sleep=nudge.onUserTalk(sleep,t) },
    close () { fs.rmSync(ws,{recursive:true,force:true}) }
  }
}

test('ON03｜quiet reading is unknown location, never confirmed departure', () => {
  const p = presence.createPresence({ now: () => T, idleSec: () => 3600 })
  assert.equal(p.get().declaredAway, false)
  assert.equal(p.get().returnSignal, 'unknown')
})
test('ON06｜shell and unknown fullscreen cannot create game sessions over twelve hours', () => {
  for (const pname of ['explorer', 'StartMenuExperienceHost', 'unknown-app', 'vlc']) {
    let st = game.freshState(T)
    for (let ms = 0; ms <= 12 * 60 * M; ms += 30000) {
      const r = game.tick(st, { now: T + ms, full: true, pname, enabled: true })
      assert.equal(r.action, 'none', pname)
      st = r.st
    }
  }
})
test('ON08｜conditional or role-directed sleep is not user sleep', () => {
  for (const s of ['睡了就不用回我了', '你睡了就不用回了', '如果睡了就明天再说', '莱莎晚安，你先睡吧']) {
    assert.equal(nudge.declaresSleep(s, T), false, s)
  }
  assert.equal(nudge.declaresSleep('我去睡觉了，晚安', T), true)
  assert.equal(nudge.declaresSleep('亲爱的，睡了吗，我要睡觉了，晚安，睡了就不用回了，好好睡觉吧', T), true)
})
test('ON10｜unavailable idle reading must not manufacture presence', () => {
  const p = presence.createPresence({ now: () => T, idleSec: () => { throw Error('unavailable') } })
  assert.equal(p.get().state, 'unknown')
  assert.equal(p.get().returnSignal, 'unknown')
})
test('ON04｜unknown source never confirms a return', () => {
  let st = { phase: 'gone', count: 0, awayAt: T }
  for (let i = 0; i < 10; i++) {
    st = missing.resolveTick(st, 'unknown')
    assert.notEqual(st.event, 'back')
  }
})

test('ON01｜tagged and foreign input through production source/presence/return boundary never wakes or welcomes', () => {
  const w=world()
  try {
    w.bedtime(); w.p.noteUserMessage('我要睡觉了，晚安'); w.missing.tick();w.missing.tick()
    for(let i=0;i<100;i++){w.advance(30000);w.input(true,inputSource.INPUT_TAG);w.input(true,99);w.missing.tick();assert.equal(w.p.get().sleeping,true)}
    assert.equal(w.source.snapshot().humanSeq,0)
    assert.equal(w.returned.length,0)
    assert.equal(expression.list({dir:w.ws}).filter(e=>e.kind==='back').length,0)
  } finally {w.close()}
})
test('ON02｜real/unflagged takeover during an action is never suppressed; foreign/unknown yields safely', () => {
  const w=world()
  try {
    const a=w.source.begin('drag');w.input(true,inputSource.INPUT_TAG)
    assert.equal(w.source.yieldSince(a.base).yield,false)
    w.input(false);assert.deepEqual(w.source.yieldSince(a.base).source,'os-unflagged')
    assert.equal(w.source.end(a.id,'cancelled'),true);assert.equal(w.source.end(a.id,'late-complete'),false)
    const b=w.source.begin('key');w.source.markUnavailable();assert.equal(w.source.yieldSince(b.base).source,'unknown')
    w.advance(61000);w.source.sweep();assert.equal(w.source.snapshot().actions,0)
    assert.equal(w.returned.length,0)
  }finally{w.close()}
})
test('ON04/05｜confirmed departure -> new local evidence -> one candidate, cross-channel claim and revoke', () => {
  const w=world()
  try {
    w.input(false);w.p.noteUserMessage('我出门了');w.missing.tick();w.missing.tick()
    w.advance(11*M);w.input(true,inputSource.INPUT_TAG);w.missing.tick();assert.equal(w.returned.length,0)
    w.input(false);w.missing.tick();w.missing.tick();w.missing.tick()
    assert.equal(w.left.length,1);assert.equal(w.returned.length,1)
    const c=expression.list({dir:w.ws}).find(e=>e.kind==='back');assert.ok(c)
    assert.equal(expression.claim({dir:w.ws,id:c.id,by:'desktop',now:w.t,roleId:'test-role',workspace:w.ws,genId:'1'}).ok,true)
    assert.equal(expression.claim({dir:w.ws,id:c.id,by:'qq',now:w.t}).ok,false)
    returnEvents.cancel(expression)
    assert.equal(expression.stillValid({dir:w.ws,id:c.id,by:'desktop',now:w.t}).ok,false)
    assert.equal(expression.countsAsSaid({displayed:false,spoken:false}),false)
    assert.equal(expression.list({dir:w.ws}).filter(e=>e.status==='said').length,0)
  }finally{w.close()}
})
test('ON07｜game runtime and observed participation are separate; sleep, suspend and resume do not invent play', () => {
  let mono=0; const p=require('../src/main/gameParticipation').create({mono:()=>mono,now:()=>T+mono,instanceId:'i'})
  const id=p.begin('sekiro'); p.sample({gameForeground:true,sourceAvailable:true,localIdleMs:0})
  for(let i=0;i<180;i++){mono+=1000;p.sample({gameForeground:true,sourceAvailable:true,localIdleMs:i*1000})}
  assert.ok(p.state().confirmedMs<=121000);const n=p.state().confirmedMs
  for(let i=0;i<120;i++){mono+=1000;p.sample({gameForeground:true,sourceAvailable:true,localIdleMs:0,sleeping:true})}
  assert.equal(p.state().confirmedMs,n)
  mono+=8*3600e3;p.sample({gameForeground:true,sourceAvailable:true,localIdleMs:0,sleeping:true})
  assert.equal(p.state().confirmedMs,n)
  assert.equal(p.finish(id).duplicate,undefined);assert.equal(p.finish(id).duplicate,true)
})
test('ON08｜01:29 to 14:53: expiry/dream/device changes do not erase declaration; a new message is answered', () => {
  const w=world()
  try{
    w.bedtime()
    for(let i=0;i<28;i++){w.advance(30*M);w.input(true,inputSource.INPUT_TAG);w.missing.tick();assert.equal(sleepPolicy.active(w.sleep,w.t),true)}
    assert.equal(w.returned.length,0);assert.match(sleepPolicy.block(w.sleep,w.t),/尚未确认醒来/)
    w.awake();w.p.noteUserMessage('刚刚睡醒呢');assert.equal(w.p.get().state,'here');assert.equal(sleepPolicy.active(w.sleep,w.t),false)
    w.missing.tick();w.missing.tick();assert.equal(w.returned.length,0)
  }finally{w.close()}
})
test('ON09｜monologue original expiry and scene identity do not renew with repeated lines', () => {
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'overnight-mono-'));let now=T
  try{const s=require('../src/main/companion/soliloquy').createSoliloquy({file:path.join(ws,'mono.json'),now:()=>now})
    s.open('旧稿白丸名字栏','old');now+=29*M;s.addLine('还是那个名字栏');now+=2*M;assert.equal(s.current(),null)
    s.open('新事项','new');now-=5*M;assert.equal(s.current(),null)
  }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
test('ON10｜stale worker callbacks, unavailable source, backward clock and restart do not create back', () => {
  const w=world()
  try{
    w.p.noteUserMessage('我出门了');w.missing.tick();w.missing.tick()
    w.source.markUnavailable();const a=w.source.checkpoint();w.advance(30*M)
    assert.equal(w.source.accept({type:'input',instanceId:'old-worker',injected:false}),false)
    assert.equal(w.source.yieldSince(a).yield,true);w.missing.tick();assert.equal(w.returned.length,0)
    const p=presence.createPresence({now:()=>w.t,idleSec:()=>-1});p.setContext({dir:w.ws,roleId:'test-role'});assert.equal(p.get().declaredAway,true)
    p.setContext({dir:w.ws,roleId:'other-role'});assert.equal(p.get().declaredAway,false)
  }finally{w.close()}
})
test('judge｜strict required booleans: strings, empty output and missing rows never PASS',()=>{
  const j=require('../tools/overnight-judge')
  assert.equal(j.judge([{id:'ON01',executed:true,pass:'MISMATCH'}],['ON01']).overall,'FAIL')
  assert.equal(j.judge([],['ON01']).overall,'INCOMPLETE')
  assert.equal(j.threeSteps('一、机の上を片づける。\n二、ゴミを捨てる。\n三、最後に拭く。'),true)
  assert.equal(j.threeSteps('先把最显眼的三个角落整理一下。'),false)
})

test('ON11｜source-preserving corrections, derived events, scope, stale preview and rollback',()=>{
  const c=require('../src/main/companion/eventCorrections'), self=require('../src/main/companion/self')
  const w=world(),date='2026-11-20', file=path.join(w.ws,'self','events',date+'.jsonl')
  try {
    fs.mkdirSync(path.dirname(file),{recursive:true})
    const rows=[{t:T,kind:'narration',text:'他开始玩《explorer》了'},{t:T+1,kind:'user',text:'explorer 中有我的作品'},{t:T+2,kind:'narration',text:'陪他玩了《sekiro》一场'}]
    const original=rows.map(JSON.stringify).join('\n')+'\n';fs.writeFileSync(file,original)
    const diaryFile=path.join(w.ws,'self','days','2026-11-09.md'),diary='今天整理自己的笔记。陪他玩explorer的时候，他老是退出。明天继续整理。'
    fs.mkdirSync(path.dirname(diaryFile),{recursive:true});fs.writeFileSync(diaryFile,diary)
    const plan=c.preview(w.ws,date);assert.equal(plan.affected.length,1)
    fs.appendFileSync(file,'\n');assert.equal(c.apply(plan).reason,'source-changed');fs.writeFileSync(file,original)
    const r=c.apply(plan);assert.equal(r.ok,true);assert.equal(r.sourceUnchanged,true)
    assert.equal(fs.readFileSync(r.sourceBackup,'utf8'),original)
    assert.equal(self.readEvents(w.ws,date).length,2)
    assert.deepEqual(c.project(path.join(w.ws,'other-role'),rows),rows)
    assert.equal(JSON.parse(fs.readFileSync(r.summary)).events.length,2)
    assert.equal(fs.readFileSync(diaryFile,'utf8'),diary);assert.doesNotMatch(self.readDay(w.ws,'2026-11-09'),/陪他玩explorer/);assert.match(self.readDay(w.ws,'2026-11-09'),/整理自己的笔记/)
    c.rollback(w.ws,plan.affected.map(x=>x.eventId).concat(plan.summaries.map(x=>x.correctionId)));assert.equal(self.readEvents(w.ws,date).length,3)
    assert.equal(self.readDay(w.ws,'2026-11-09'),diary)
    assert.equal(fs.readFileSync(file,'utf8'),original)
  }finally{w.close()}
})
test('ON05｜partial stream cannot leak an unauthorized welcome; ordinary greetings survive',()=>{
  const c=require('../src/main/companion/presenceClaims'),seen=[];const s=c.stream(x=>seen.push(x))
  s.push('欢迎你回');assert.equal(seen.length,0);s.push('来！早上好。');s.flush()
  assert.deepEqual(seen,['早上好。']);assert.equal(c.clean('おかえり。ノートを読むね。'),'ノートを読むね。')
  assert.equal(c.clean('おや、しばらくぶりだね。'),'')
  assert.equal(c.clean('好久不见！早上好。'),'早上好。')
})
test('ON05｜production bubble/subtitle outlet rejects unsourced return, sleep and late role callback',async()=>{
  const p=require.resolve('../src/main/companion'),saved=require.cache[p]
  let sleeping=false,identity='a';const sent=[]
  require.cache[p]={id:p,filename:p,loaded:true,exports:{userSleepActive:()=>sleeping,returnEventValid:id=>id==='authorized',outputContext:()=>identity}}
  try{
    const pb=require('../src/main/petBridge');pb.setContinuity(require.cache[p].exports);pb.attach({bcast:(ch,data)=>sent.push(data)})
    assert.equal((await pb.invoke('pet_say',{script:'欢迎回来！'})).suppressed,true);assert.equal(sent.length,0)
    const r=await pb.invoke('pet_say',{script:'早上好。',speech:false});assert.ok(r.seq)
    identity='b';assert.equal(pb.subtitle({seq:r.seq,text:'旧角色迟到字幕'}).ok,false)
    sleeping=true;assert.equal((await pb.invoke('pet_say',{script:'看我新写的笔记。',speech:false})).suppressed,true)
    assert.ok((await pb.invoke('pet_say',{script:'提醒事项到时间了。',speech:false,continuityKind:'alarm'})).seq)
  }finally{require('../src/main/petBridge').setContinuity(null);if(saved)require.cache[p]=saved;else delete require.cache[p]}
})
test('ON06/07｜protection cap requires new human evidence; a changed title or two-hour tick cannot rearm',()=>{
  let st=game.freshState(T)
  const tick=(ms,extra={})=>{const r=game.tick(st,{now:T+ms,mono:ms,full:true,pname:'sekiro',enabled:true,evidence:{available:true,humanAt:T+ms},windowId:'w',...extra});st=r.st;return r}
  tick(0);assert.equal(tick(5*M).action,'enter')
  tick(6*M,{gameActive:true,gameEnteredBy:'auto:sekiro'})
  const cap=2*60*M;tick(cap,{gameActive:false})
  for(let i=1;i<=720;i++)assert.equal(tick(cap+i*M,{evidence:{available:true,humanAt:T+cap}}).action,'none')
  assert.equal(tick(cap+721*M).action,'none');assert.equal(tick(cap+726*M).action,'enter')
})
test('ON03/10｜watch-time never creates absence/back from idle, and unknown failures stay unknown',()=>{
  const s=require('../src/main/companion/watch-time').createTimeSense({cfgGet:()=>({tsMorning:false,tsSleepNudge:false}),idleMs:()=>idle})
  let idle=0
  for(const minutes of [0,15,30,60,720,0]){idle=minutes*M;assert.equal(s.tick(T+minutes*M),null)}
  idle=-1;assert.equal(s.tick(T),null)
  assert.equal(presence.signalReader(()=>{throw Error('missing')})(),'unknown')
})
test('ON09｜production material selection rejects pre-sleep, expired, future and mismatched sources without renewal',()=>{
  assert.equal(require('../src/main/companion/chatter').parseDecision('［沉默］').silent,true)
  const m=require('../src/main/companion/materialFacts')
  const rows=[{at:T-24*3600e3,role:'user',content:'旧稿白丸名字栏'},{at:T-M,role:'user',content:'睡前旧素材'},{at:T+M,role:'user',content:'新消息'},{at:T+3*M,role:'user',content:'未来'},{at:T+M,sceneKey:'old',role:'user',content:'旧场景'}]
  const b=m.historyBlock(rows,{now:T+2*M,sleepAt:T,scene:'new'})
  assert.match(b,/新消息/);assert.doesNotMatch(b,/旧稿|睡前|未来|旧场景/)
  assert.equal(m.historyBlock(rows,{now:T+3*3600e3}), '')
})
test('ON03｜remote/IM user messages answer interaction but do not prove a local return',()=>{
  const w=world()
  try{
    w.p.noteUserMessage('我出门了');w.missing.tick();w.missing.tick();w.advance(11*M)
    w.p.noteUserMessage('我回来了',{channel:'remote'});w.missing.tick();w.missing.tick()
    assert.equal(w.p.get().declaredAway,true);assert.equal(w.returned.length,0)
  }finally{w.close()}
})
test('ON07｜actual gameMode sampler/history/notification survives short resume without duplicate accounting',()=>{
  let mono=0,sleeping=false,idle=0,sample=null;const notifications=[],saved=[]
  const realInterval=global.setInterval,realClear=global.clearInterval
  const cfg={gameMode:true,gameModeCorner:'none',gameModeGreet:false,danmakuOn:false,gameHistory:[]}
  const substitutes={
    '../src/main/store':{get:()=>({global:{companion:cfg}}),patchGlobal:x=>Object.assign(cfg,x.companion)},
    '../src/main/companion/pet':{getPos:()=>({x:1,y:1}),setQuiet:()=>{}},
    '../src/main/companion':{userSleepActive:()=>sleeping,attentionReset:()=>{}},
    '../src/main/fullscreen':{foreground:()=>({name:'sekiro'})},
    '../src/main/inputSource':{singleton:{snapshot:()=>({available:true,humanIdleMs:idle})}},
    '../src/main/companion/inferBus':{singleton:{setGameMode:async()=>{}}},
    '../src/main/danmaku':{stop:()=>{}},
    '../src/main/gameParticipation':{create:()=>require('../src/main/gameParticipation').create({mono:()=>mono,now:()=>T+mono})}
  }
  const realParticipation=require('../src/main/gameParticipation');substitutes['../src/main/gameParticipation']={create:()=>realParticipation.create({mono:()=>mono,now:()=>T+mono})}
  const target=require.resolve('../src/main/gameMode'),oldTarget=require.cache[target]
  try{
    for(const [f,exports]of Object.entries(substitutes)){const p=require.resolve(f);saved.push([p,require.cache[p]]);require.cache[p]={id:p,filename:p,loaded:true,exports}}
    delete require.cache[target];global.setInterval=fn=>{sample=fn;return {unref(){}}};global.clearInterval=()=>{}
    const gm=require(target);gm.setMemoryListener(e=>notifications.push(e))
    assert.equal(gm.enter('auto:explorer',{name:'explorer'}).on,false)
    gm.enter('auto:sekiro',{name:'sekiro'})
    for(let i=0;i<120;i++){mono+=1000;idle=0;sample()}
    sleeping=true;for(let i=0;i<120;i++){mono+=1000;sample()}
    gm.exit('auto-exit');const first=cfg.gameHistory[0];assert.ok(first.confirmedMs<=121000);assert.equal(cfg.gameHistory.length,1)
    assert.equal(gm.exit('late').already,true);assert.equal(cfg.gameHistory.length,1)
    sleeping=false;gm.enter('auto:sekiro',{name:'sekiro',resume:true});for(let i=0;i<60;i++){mono+=1000;sample()};gm.exit('manual')
    assert.equal(cfg.gameHistory.length,1);assert.equal(cfg.gameHistory[0].sessionId,first.sessionId)
    const exits=notifications.filter(e=>e.ev==='exit');assert.equal(exits.length,2)
    assert.equal(exits.reduce((n,e)=>n+e.deltaConfirmedMs,0),cfg.gameHistory[0].confirmedMs)
    assert.equal(notifications.filter(e=>e.ev==='enter').length,1)
  }finally{
    global.setInterval=realInterval;global.clearInterval=realClear
    if(oldTarget)require.cache[target]=oldTarget;else delete require.cache[target]
    for(const [p,old]of saved){if(old)require.cache[p]=old;else delete require.cache[p]}
  }
})
test('ON09/10｜carry, narrated activity and goals dated after a clock rollback cannot be current facts',()=>{
  const p=require('../src/main/companion/preoccupation'),a=require('../src/main/companion/autonomy')
  assert.equal(p.carryPartOf({topic:'旧稿',t:T+M},T),'')
  assert.equal(p.carryPartOf({topic:'旧稿',t:T-4*86400000},T),'')
  assert.equal(p.narrationPartOf([{t:T+M,text:'整理自己的笔记'}],T),'')
  assert.equal(p.goalPartOf([{status:'active',title:'整理',updatedAt:T+M}],T),'')
  assert.equal(a.carryLineOf({topic:'名字栏',t:T+M},()=>T),'')
})
