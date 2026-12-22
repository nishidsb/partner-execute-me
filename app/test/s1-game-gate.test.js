'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path')
const { createInferBus, singleton: bus } = require('../src/main/companion/inferBus')
const identity = require('../src/main/windowIdentity')
const llm = require('../src/main/companion/llm')
const local = require('../src/main/companion/localLlm')
const resources = require('../src/main/companion/localTalkResources')
const source = name => fs.readFileSync(path.join(__dirname, '../src/main', name + '.js'), 'utf8')
function slice (name, from, to) {
  const s = source(name), a = s.indexOf(from), b = s.indexOf(to, a + from.length)
  assert.ok(a >= 0 && b > a)
  return s.slice(a, b)
}
function host (t) {
  const listeners = new Set(), keys = new Set(), calls = [], events = []
  const state = { fg: { name: 'code' }, manual: false, full: false, seq: 10 }
  const old = global.fetch
  global.fetch = async (url, o = {}) => { calls.push(String(url)); throw Error('blocked synthetic fetch') }
  bus._reset(); bus._setFetch(global.fetch)
  const fullscreen = { foreground: () => state.fg, isFull: () => state.full,
    onSample (cb) { listeners.add(cb); return () => listeners.delete(cb) } }
  const inputSource = { singleton: { snapshot: () => ({ humanSeq: state.seq }), on (_, fn) { keys.add(fn); return () => keys.delete(fn) } } }
  const modules = { '../fullscreen': fullscreen, '../gameMode': { state: () => ({ on: state.manual }) },
    '../windowIdentity': identity, '../launcher': { cards: () => [{ target: 'D:/card/Arcade.exe' }] }, './inferBus': { singleton: bus } }
  const env = { inputSource, talkResources: { suspend: () => events.push('suspend') }, cancelSpeech: () => {}, blankInst: null,
    stageInst: { invalidate: why => events.push(why) }, autonomyInst: null,
    store: { get: () => ({global:{companion: { gameExeList: 'configured.exe', gameAutoProcesses:['other'], gameLib:[{exe:'Library.exe'}] }}}) },
    require: n => { assert.ok(modules[n], n); return modules[n] } }
  const stop = vm.runInNewContext(slice('companion/index','function gameExeSet ()','function startAutonomy ()') + '\nstartGameGate(); stopGameGate', env)
  t.after(() => { stop(); local.configure({ on:false }); global.fetch = old; bus._reset(); bus._setFetch(null) })
  return { calls, events, state, foreground (name, full, patch = {}) {
    state.fg = { name, ...patch }; state.full = full
    for (const fn of listeners) fn(state.fg, full)
  }, key (real) { if (real) state.seq++; for (const fn of keys) fn({ humanSeq:state.seq,otherSeq:3 }) } }
}

test('S1 existing foreground identities, including member lists, yield instantly without mode debounce', t => {
  const w = host(t)
  for (const name of ['chrome.exe','msedge','Firefox','potplayer','PotPlayerMini64.exe','vlc','mpv','bilibili','Code','WindowsTerminal','PowerPnt','WINWORD','idea64','steam','explorer','electron','Partner.execute(me);']) {
    w.foreground(name,true); assert.equal(bus.isGamePeriod(),false,name)
  }
  w.foreground('unknown',true,{own:true}); assert.equal(bus.isGamePeriod(),false)
  w.foreground('unknown',true,{cls:'WorkerW'}); assert.equal(bus.isGamePeriod(),false)
  w.foreground('unknown',false); assert.equal(bus.isGamePeriod(),false)
  w.foreground('chrome',true); w.foreground('unlisted-borderless',true)
  assert.equal(bus.isGamePeriod(),true); assert.deepEqual(w.events,['suspend'])
  assert.equal(identity.gameNow({name:'not-listed'},false),false)
})
for (const name of ['starrail','Arcade','configured','other','Library','unknown-full','manual']) {
  test('S1 zero local model, screenshot and WMI for ' + name, async t => {
    const w = host(t)
    w.state.manual = name === 'manual'; w.foreground(name,name==='unknown-full')
    assert.equal(bus.isGamePeriod(),true)
    local.configure({on:true})
    assert.equal(await local.probe({force:true}),false)
    assert.equal(local.pick('side'),null)
    let work = 0
    const task = () => { work++ }
    const no = fn => assert.rejects(fn,/game-yield/)
    const opts = { baseUrl:'http://127.0.0.1:11434/v1', model:'synthetic', messages:[] }
    for (const fn of [llm.chatOnce,llm.chatOnceImpl,llm.chatStreamAuto,llm.chatStream,llm.chatStreamImpl,llm.listModels]) await no(() => fn(opts))
    await no(() => bus.run('llm',task)); await no(() => bus.runSide(task))
    await bus.runAutoVision(task,{trialApproval:{gameCpuOptIn:true}})
    bus.setLocal('http://127.0.0.1:11434/v1','synthetic:4b'); await bus._heartbeatOnce(); await bus._sweepMemory()
    const r = resources.create({eligible:()=>true,platform:'win32',exec:task,readCpu:task})
    r.sample(); r.stop()
    const adapter = require('../src/main/companion/desktopAwareness').create({cfgGet:()=>({desktopAwarenessOn:true,watchEnabled:true,desktopAwarenessVisual:true,desktopAwarenessGameCpuTrial:true}),capture:task,visual:task,role:()=> 'a'})
    for(let i=1;i<5;i++)adapter.sample({at:1e6+i*2000,fg:{name,hwnd:'1'},gameHold:bus.isGamePeriod(),input:{available:true,humanIdleMs:1,humanSeq:i}})
    await adapter.drain(); adapter.stop()
    assert.equal((await require('../src/main/companion/vision').probe(true)).ok,false)
    let extraction=0,recall=0
    const mem = vm.runInNewContext(slice('assistant/index','function memoryExtract (','function memoryFacts (') +
      slice('assistant/index','function memoryRecallText (','/** 角色工作区路径') + '\n({memoryExtract,memoryRecallText})', {
      require:()=>({singleton:bus}), ready:true, memory:{extractTurn(){extraction++;return ['fact']},recent(){return[]},recallForPrompt(){recall++;return [{shown:'fixture memory'}]}},getProvider:()=>null })
    assert.equal(mem.memoryExtract('a','sample','reply').length,1);assert.match(mem.memoryRecallText('a','sample'),/fixture memory/)
    assert.equal(extraction,1);assert.equal(recall,1)
    const stage = require('../src/main/companion/stageRunner').create({stage:{start:task},spark:{readGates:()=>({gameOn:bus.isGamePeriod()}),release(){}},
      wsDir:()=>'',activity:{current:task},writer:{route:task},llm:{chatOnce:task},fetchImpl:task})
    await stage.runSession()
    assert.equal(work,0);assert.deepEqual(w.calls,[])
  })
}

test('S1 full browser to full game aborts in-flight local requests and queue without new local work',async t=>{
  const w=host(t),calls=[]
  w.foreground('chrome',true)
  const wait = signal => new Promise((resolve,reject)=>{
    calls.push(signal);signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })
  global.fetch=async (url,opts)=>wait(opts.signal)
  const args={baseUrl:'http://127.0.0.1:11434/v1',apiKey:'fixture',model:'synthetic',messages:[]}
  const running=bus.run('llm',wait)
  await new Promise(resolve=>setImmediate(resolve))
  const queue=bus.run('llm',()=>{throw Error('must not start')})
  const other=[llm.chatStreamAuto(args),llm.chatOnce(args),llm.chatStream(args)]
  const done=Promise.allSettled([running,queue,...other])
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(bus.status().waiting.length,1);assert.equal(calls.length,4)
  w.foreground('unknown-game',true)
  assert.ok(calls.every(s=>s.aborted))
  const results=await done;assert.ok(results.every(r=>r.status==='rejected'));assert.equal(calls.length,4)
  assert.equal(bus.status().holder,null);assert.equal(bus.status().waiting.length,0);assert.equal(bus.status().computeActive,0)
})
test('S1 real input cancels background only and never acts on injected input',async t=>{
  const w=host(t),seen=[]
  const hold=signal=>new Promise((resolve,reject)=>{seen.push({signal,resolve});signal.addEventListener('abort',()=>reject(signal.reason),{once:true})})
  const bg=bus.guard(hold),fg=bus.guard(hold,{background:false})
  w.key(false);assert.ok(seen.every(x=>!x.signal.aborted))
  w.key(true);await assert.rejects(bg,/human-return/);assert.equal(seen[1].signal.aborted,false)
  seen[1].resolve('ok');assert.equal(await fg,'ok')
})
test('S1 online requirement prevents periodic GPU PowerShell and drops stale results on game entry',()=>{
  let clock=50000,probes=0,killed=0,ready=false,game=false,finish
  const r=resources.create({platform:'win32',now:()=>clock,eligible:()=>ready,game:()=>game,readCpu:()=>[],exec:(exe,args,opts,cb)=>{
    assert.equal(exe,'powershell.exe');probes++;finish=cb;return{kill(){killed++}}
  }})
  for(let i=0;i<90;i++){clock+=1000;r.sample()}
  assert.equal(probes,0);ready=true;r.sample();assert.equal(probes,1)
  game=true;r.sample();finish(null,'{"load":20,"total":8,"used":3}')
  clock+=60000;r.sample();assert.equal(r.status().gpuLoad,undefined);assert.equal(killed,1);assert.equal(probes,1)
})
test('S1 diagnostic game transition during /api/ps cannot start an unload after resolution',async()=>{
  const b=createInferBus(),calls=[]
  b.setLocal('http://127.0.0.1:11434/v1','fixture')
  b._setFetch(async (url,{signal})=>{calls.push(url);await b.setGameMode(true);assert.equal(signal.aborted,true);return{ok:true,json:async()=>({models:[{name:'other'}]})}})
  await assert.rejects(b._sweepMemory(),/game-yield/);assert.equal(calls.length,1);b.stop();b._setFetch(null)
})


test('S1 even an unnamed borderless foreground yields, known non-games override configured entries',()=>{
  assert.equal(identity.gameNow({pid:999,hwnd:'abc',name:''},true,null),true)
  assert.equal(identity.gameNow({name:'unlisted.exe'},true,null),true)
  for(const name of ['Chrome','PotPlayerMini64','VLC','firefox','idea64','msedge']){
    assert.equal(identity.gameNow({name},true,[name]),false)
  }
})

test('S1 main provider, local ASR, Bili and traditional OCR cannot retrieve or infer in a game',async t=>{
  const w=host(t);w.foreground('unlisted',true)
  const core=await import('../src/assistant/core/models/index.js')
  core.setInferenceGuard(bus.guard);t.after(()=>core.setInferenceGuard(null))
  const provider=core.createProvider({type:'openai',baseUrl:'http://localhost:1234/v1',model:'test'})
  await assert.rejects(()=>provider.chat({messages:[],background:false}),/game-yield/)
  const transcribe=require('../src/main/bili/transcribe')
  for(const call of [transcribe.transcribeAudioFile,transcribe.transcribeBvid,require('../src/main/bili/asr-service').transcribe]){
    await assert.rejects(()=>call('',''),/game-yield/)
  }
  const duty=require('../src/main/bili/duty')
  assert.equal((await duty.makeToolExec('',{},null,()=>{})('bili_search',{keyword:'test'})).error,'game-yield')
  await duty.verifyOne({bv:'fixture',rpid:42},{aidCache:new Map([['fixture',{aid:123}]])})
  assert.equal((await require('../src/main/companion/biliWatch').biliWatch({query:'sample'})).error,'game-yield')
  let probes=0
  const trap=()=>{probes++;throw Error('unexpected game probe')}
  const stubs={electron:{app:{getPath:trap}},'node:path':path,'./ocr':{warm:trap,readFrame:trap},'./capture':{grabRegion:trap,excludeSelf:trap},
    './board':{createBoard:()=>({reset(){}})},'./segment':{createSegmenter:()=>({reset(){}})},'../inferBus':{singleton:bus}}
  const screen=vm.runInNewContext(source('companion/screentext/index')+'\nmodule.exports',{
    module:{},__dirname,require:n=>stubs[n]})
  const ocr=screen.create({cfgGet:()=>({screenTextOn:true,screenTextRect:{w:100,h:100}})})
  await ocr.tick();assert.equal((await ocr.once()).ok,false)
  assert.equal(probes,0);assert.deepEqual(w.calls,[])
})

test('S1 owner cancellation reaches a local side task before any cloud fallback',async t=>{
  host(t);const ctrl=new AbortController(),calls=[]
  llm.setRouter({side:()=>({baseUrl:'http://127.0.0.1:11434/v1',model:'local'})})
  t.after(()=>llm.setRouter(null))
  global.fetch=(url,o)=>new Promise((resolve,reject)=>{
    calls.push({url,signal:o.signal});o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true})
  })
  const job=llm.chatOnce({signal:ctrl.signal,baseUrl:'https://fixture.invalid/v1',model:'cloud',messages:[]})
  assert.equal(bus.status().sideActive,1);ctrl.abort();assert.equal(calls[0].signal.aborted,true)
  await assert.rejects(job);assert.equal(calls.length,1);assert.equal(bus.status().sideActive,0)
})

test('S1 a failed GPU spawn, cancelled refresh and offline switch never retain stale telemetry',async()=>{
  let clock=50000,count=0,killed=0,cb,online=true
  const r=resources.create({platform:'win32',now:()=>clock,eligible:()=>online,game:()=>false,readCpu:()=>[],exec:(_exe,_args,_opts,done)=>{
    if(++count===1)throw Error('synthetic spawn failure')
    cb=done;return {kill(){killed++}}
  }})
  await r.refresh();assert.equal(r.status().probing,false);clock+=31000
  const c=new AbortController(),pending=r.refresh(c.signal);c.abort();await pending
  cb(null,'{"load":20,"used":2,"total":8}');assert.equal(r.status().gpuLoad,undefined);assert.equal(killed,1)
  clock+=31000;r.sample();online=false;r.sample();cb(null,'{"load":10,"used":1,"total":8}')
  assert.equal(killed,2);assert.equal(r.status().gpuLoad,undefined);clock+=31000;r.sample();assert.equal(count,3)
})


test('S1 game permits remote web and FF14 retrieval while suppressing local speaker and VAD preparation',async t=>{
  const w=host(t),web=await import('../src/assistant/core/tools/web.js'),ff=require('../src/main/ff14')
  web.setRetrievalGuard(bus.guard);t.after(()=>web.setRetrievalGuard(null))
  const signals=[],complete=[]
  const pending=(url,{signal})=>new Promise((resolve,reject)=>{
    signals.push(signal);complete.push(()=>resolve(new Response(String(url).includes('huijiwiki')?JSON.stringify({query:{search:[{title:'fixture',snippet:'guide'}]}}):String(url).includes('garlandtools')?'[]':'<p>fixture guide</p>')))
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })
  global.fetch=pending
  const jobs=[web.fetchText('https://synthetic.invalid/'),ff.wikiSearch('fixture',pending)]
  const results=Promise.allSettled(jobs)
  w.foreground('starrail',false);assert.equal(signals.length,2);assert.ok(signals.every(s=>!s.aborted))
  complete.forEach(fn=>fn());assert.ok((await results).every(r=>r.status==='fulfilled'))
  const guide=web.fetchText('https://synthetic.invalid/'),items=ff.gtSearch('fixture',pending)
  complete.slice(2).forEach(fn=>fn());await guide;assert.deepEqual(await items,[])
  assert.equal((await require('../src/main/companion/vad').ensure()).reason,'game-yield')
  assert.equal((await require('../src/main/companion/voiceprint').ensureEngine()).reason,'game-yield')
  assert.equal(signals.length,4);assert.deepEqual(w.calls,[])
})

function autonomyHost (t, extra) {
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'s1-autonomy-'))
  const spark=require('../src/main/companion/sparkBus').createSparkBus()
  const listeners=new Set(), input={available:true,humanSeq:42}
  const snapshot=()=>({...input})
  const inputSource={snapshot,checkpoint:snapshot,yieldSince:base=>({yield:input.humanSeq>base.humanSeq}),
    on(_,cb){listeners.add(cb);return()=>listeners.delete(cb)}}
  const auto=require('../src/main/companion/autonomy').create({spark,inputSource,rand:()=>0,
    busy:()=>false,gameOn:()=>false,wsDir:()=>dir,roleId:()=>'fixture',pool:()=>({themes:['synthetic']}),
    cfgGet:()=>({autonomyLevel:1}),...extra})
  t.after(()=>{auto.stop();fs.rmSync(dir,{recursive:true,force:true})})
  return {auto, dir, spark, input, listeners, cur:()=>require('../src/main/companion/activity').current(dir),
    emit(){for(const cb of listeners)cb(snapshot())}}
}
async function within (job, ms=500) {
  let timer
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timed out waiting for yield')),ms)})
  try {return await Promise.race([job,timeout])} finally {clearTimeout(timer)}
}
for (const field of ['roleId','workspace']) for (const when of ['before','during']) {
  test('S1 autonomy preserves a different '+field+' '+when+' a video',async t=>{
    const ac=require('../src/main/companion/activity')
    let visits=0,adopted=0,entered,release
    const ready=new Promise(r=>{entered=r}), response=new Promise(r=>{release=r})
    const w=autonomyHost(t,{sleep:async()=>{},onDone:()=>{adopted++},
      biliWatchFn:async()=>{visits++;entered();return response}})
    const file=ac.currentFile(w.dir)
    if(when==='before') {
      const p=ac.begin({dir:w.dir,roleId:'fixture',kind:'write',supervised:true,[field]:'foreign'})
      ac.finish(p.activityId,{dir:w.dir,status:'paused',why:'human-return'})
    }
    let preserved=when==='before'?fs.readFileSync(file):null
    const job=w.auto.tick({force:true})
    if(when==='during') {
      await within(ready)
      preserved=Buffer.from(JSON.stringify({...w.cur(),[field]:'foreign'}))
      fs.writeFileSync(file,preserved)
    }
    release({ok:true,durationSec:900,title:'synthetic'})
    const outcome=await within(job)
    assert.equal(outcome.ok,false);assert.equal(visits,Number(when==='during'));assert.equal(adopted,0)
    assert.deepEqual(fs.readFileSync(file),preserved);assert.equal(w.auto.status().todayCount,0)
    assert.deepEqual(w.spark.status().claims,[]);assert.equal(w.listeners.size,0)
  })
}
for (const trigger of ['input','dialogue','game','poll']) test('S1 interrupted video releases spark and pauses on '+trigger,async t=>{
  let entered,signal,calls=0
  const ready=new Promise(r=>{entered=r})
  const w=autonomyHost(t,{
    biliWatchFn:async (args,opts)=>{calls++;signal=opts.signal;return {ok:true,durationSec:900,title:'synthetic'}},
    sleep:ms=>{entered(ms);return new Promise(()=>{})}})
  const ac=require('../src/main/companion/activity')
  const saved=ac.begin({dir:w.dir,roleId:'fixture',kind:'write',supervised:true})
  ac.finish(saved.activityId,{dir:w.dir,status:'paused',why:'work-unit-pending'})
  const job=w.auto.tick({force:true})
  assert.ok(await within(ready)>10000)
  assert.equal(w.spark.status().claims.length,1)
  w.emit();assert.equal(signal.aborted,false)
  if(trigger==='input'||trigger==='poll'){w.input.humanSeq++;if(trigger==='input')w.emit()}
  else w.auto.pause(trigger)
  if(trigger!=='poll')assert.equal(signal.aborted,true)
  const r=await within(job)
  assert.equal(r.ok,false);assert.equal(signal.aborted,true);assert.equal(calls,1)
  assert.equal(w.cur().status,'paused');assert.deepEqual(w.spark.status().claims,[]);assert.equal(w.listeners.size,0)
  assert.equal(ac.deferredWrite(w.dir,'fixture').activityId,saved.activityId)
})
test('S1 a real key interrupts a quiet model call, including while the user was already present',async t=>{
  const old=llm.chatStreamAuto
  let started,modelSignal
  const ready=new Promise(r=>{started=r})
  llm.chatStreamAuto=({signal})=>new Promise((_,reject)=>{
    modelSignal=signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});started()
  })
  t.after(()=>{llm.chatStreamAuto=old})
  const w=autonomyHost(t,{idleSec:()=>0, cfgGet:()=>({autonomyOn:true,quietOn:true,autonomyOffPeakOn:false}),
    projects:{status:()=>({active:{updatedAt:1}}),block:()=>''},llmCfg:()=>({model:'synthetic'})})
  const job=w.auto.tick();await within(ready)
  assert.equal(w.cur().kind,'autonomy-quiet');w.input.humanSeq++;w.emit()
  assert.equal(modelSignal.aborted,true);await within(job)
  assert.equal(w.cur().status,'paused');assert.equal(w.cur().pauseWhy,'user-back')
  assert.deepEqual(w.spark.status().claims,[]);assert.equal(w.listeners.size,0)
})
test('S1 a pending background Bili lookup respects its caller and stops the request chain',async t=>{
  const client=require('../src/main/bili/client'),ctrl=new AbortController(),old=global.fetch
  const requests=[];bus._reset()
  t.after(()=>{global.fetch=old;bus._reset()})
  global.fetch=async (_,opt)=>new Promise((_,reject)=>{
    requests.push(opt.signal);opt.signal.addEventListener('abort',()=>reject(opt.signal.reason),{once:true})
  })
  const job=client.subtitle('synthetic',null,{signal:ctrl.signal})
  assert.equal(requests.length,1);ctrl.abort();assert.equal(requests[0].aborted,true)
  assert.equal((await within(job)).ok,false);assert.equal(requests.length,1)
})
