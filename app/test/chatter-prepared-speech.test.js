'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createChatter } = require('../src/main/companion/chatter')
const { createPreparation } = require('../src/main/companion/narrationPreparation')

const flush = () => new Promise(resolve => setImmediate(resolve))

test('multiple sentences on one model line are separately prepared and delivered without dropping the tail',async()=>{
  const h=fixture({lines:['这一页写好了。接下来改结尾。']});const run=h.tick()
  try{
    await flush();assert.equal(h.calls.length,1);assert.equal(h.calls[0].text,'这一页写好了。')
    assert.equal(h.preparations.length,1);assert.equal(h.preparations[0].text,'接下来改结尾。');assert.deepEqual(h.notes,['这一页写好了。'])
    h.synthesized();h.finish('ended');await run
    assert.deepEqual(h.notes,['这一页写好了。','接下来改结尾。']);assert.equal(h.calls.length,2)
  }finally{h.stop()}
})

test('an inline action stays with its own successor sentence instead of moving to the preceding onset',async()=>{
  const h=fixture({lines:['这一页写好了。⟦act:笑/点头⟧接下来改结尾。']});const run=h.tick()
  try{
    await flush();assert.equal(h.calls[0].text,'这一页写好了。');assert.equal(h.preparations[0].text,'⟦act:笑/点头⟧接下来改结尾。')
    h.synthesized();h.finish('ended');await run;assert.equal(h.calls[1].text,'⟦act:笑/点头⟧接下来改结尾。')
    assert.equal(h.notes.length,2)
  }finally{h.stop()}
})
function deferred () {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return {promise,resolve}
}

// Chatter and its private preparation pool are production modules. The fixture
// controls only audio transport, parent playback receipts and host context.
function fixture ({nullToken=false, actualStart=true, question=false, failedPreparation=false, failSuccessor=false,lines}={}) {
  const clock = new Date(2026,10,29,12).getTime()
  const parentDone = deferred(), synthesized = deferred()
  const calls=[], preparations=[], cancelled=[], notes=[], delivered=[], events=[], waits=[]
  const parent = new Map([[1,'playing']])
  let context='A', chatter
  const timer = () => ({unref(){}})
  const pool = createPreparation({
    context:()=>context,
    eligible:()=>({ok:true}),
    parentOutcome:seq=>({status:parent.get(seq)||'pending'}),
    now:()=>clock,setTimeout:timer,clearTimeout:()=>{},
    synthesize:(text,{signal,parentSeq})=>{
      preparations.push({text,signal,parentSeq})
      return synthesized.promise
    }
  })
  chatter=createChatter({
    now:()=>clock,rand:()=>.5,setTimeout:timer,clearTimeout:()=>{},
    free:()=>true,cfgGet:()=>({chatterVoiceOn:true}),state:()=>({lastTalkAt:0}),presence:()=> 'here',
    sceneKey:()=>context,eligibility:()=>({ok:true}),
    prepared:()=>({silent:false,lines:lines||[question?'你想听听这篇草稿吗？':'这一页的笔记已经写好。','接下来我想把结尾再改一改。'],scene0:'A',traceId:'chatter:fixture'}),
    prepareSpeech:(text,options)=>nullToken?null:pool.prepare(text,options),
    cancelPreparedSpeech:token=>{cancelled.push(token);pool.cancel(token)},
    voiceOutcome:seq=>({status:parent.get(seq)||'pending'}),
    yieldsConversation:()=>question,
    waitVoiceDone:(seq,timeout)=>{waits.push({seq,timeout});return seq===1?parentDone.promise:Promise.resolve(true)},
    say:async(text,options)=>{
      calls.push({text,options})
      const seq=calls.length
      if(options.preparationToken){
        const ready=await pool.claim(options.preparationToken,text)
        if(!ready.ok)return{displayed:false,reason:ready.reason}
        if(failSuccessor)return{displayed:false,reason:'audio-error'}
      }
      parent.set(seq,seq===1?'playing':'ended')
      return{seq,displayed:true,playbackStarted:actualStart,speech:true,speechRequested:true}
    },
    note:text=>notes.push(text),onDelivered:d=>delivered.push(d),audit:e=>events.push(e)
  })
  chatter.start()
  return {
    chatter,calls,preparations,cancelled,notes,delivered,events,pool,waits,
    tick:()=>chatter._tick(),
    finish:status=>{parent.set(1,status);parentDone.resolve(true)},
    observationTimedOut:()=>parentDone.resolve(false),
    synthesized:()=>synthesized.resolve(failedPreparation?{ok:false}:{ok:true,url:'file:///prepared.wav',caption:'已准备的字幕'}),
    scene:value=>{context=value},
    stop:()=>{chatter.stop();pool.invalidate('fixture-cleanup')}
  }
}

test('successor synthesis overlaps parent playback without display or bookkeeping, then exact ended hands its token off once',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush()
    assert.equal(h.calls.length,1)
    assert.equal(h.preparations.length,1)
    assert.equal(h.preparations[0].parentSeq,1)
    assert.equal(h.preparations[0].text,'接下来我想把结尾再改一改。')
    assert.equal(h.notes.length,1)
    assert.equal(h.delivered.length,1)
    assert.equal(h.chatter.status().count,1)
    assert.ok(h.waits[0].timeout>90000,'normal slow-rate speech must remain observed through the real playback watchdog')
    h.synthesized();await flush()
    assert.equal(h.calls.length,1,'ready audio itself does not allocate another say')
    h.finish('ended');await run
    assert.equal(h.calls.length,2)
    assert.match(h.calls[1].options.preparationToken,/^narration:/)
    assert.equal(h.preparations.length,1)
    assert.equal(h.notes.length,2)
    assert.equal(h.chatter.status().count,2)
    assert.deepEqual(h.cancelled,[],'normal consumed handoff is never cancelled')
  }finally{h.stop()}
})

for(const outcome of ['failed','timeout','interrupted','pending','playing','stale'])test('settled waiter cannot hand off a parent with outcome '+outcome,async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.synthesized();h.finish(outcome);await run
    assert.equal(h.calls.length,1)
    assert.equal(h.notes.length,1)
    assert.equal(h.cancelled.length,1)
  }finally{h.stop()}
})

test('wait observation timeout never guesses that the parent finished',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.synthesized();h.observationTimedOut();await run
    assert.equal(h.calls.length,1);assert.equal(h.cancelled.length,1)
  }finally{h.stop()}
})

test('stop revokes preparation while parent waiter is still pending',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.chatter.stop()
    assert.equal(h.cancelled.length,1)
    assert.equal(h.preparations[0].signal.aborted,true)
    h.synthesized();h.finish('ended');await run
    assert.equal(h.calls.length,1);assert.equal(h.notes.length,1)
  }finally{h.stop()}
})

test('scene change retires prepared successor instead of reusing it in the new scene',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.scene('B');h.synthesized();h.finish('ended');await run
    assert.equal(h.calls.length,1);assert.equal(h.cancelled.length,1)
  }finally{h.stop()}
})

test('stop then restart in the same scene cannot revive the old narration tail',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.chatter.stop();h.chatter.start()
    h.synthesized();h.finish('ended');await run
    assert.equal(h.calls.length,1)
    assert.equal(h.cancelled.length,1)
    assert.equal(h.notes.length,1)
  }finally{h.stop()}
})

test('question yields this turn to user without preparing or consuming an unseen tail',async()=>{
  const h=fixture({question:true})
  try{
    await h.tick()
    assert.equal(h.calls.length,1);assert.equal(h.preparations.length,0)
    assert.equal(h.notes.length,1);assert.equal(h.delivered.length,1)
  }finally{h.stop()}
})

test('null preparation token permits ordinary successor only after proven parent ended',async()=>{
  const h=fixture({nullToken:true});const run=h.tick()
  try{
    await flush();assert.equal(h.calls.length,1)
    h.finish('ended');await run
    assert.equal(h.calls.length,2);assert.equal(h.calls[1].options.preparationToken,undefined)
    assert.equal(h.preparations.length,0)
  }finally{h.stop()}
})

test('display acknowledgment alone does not start speculative audio',async()=>{
  const h=fixture({actualStart:false});const run=h.tick()
  try{
    await flush();assert.equal(h.preparations.length,0)
    h.finish('failed');await run
    assert.equal(h.calls.length,1)
  }finally{h.stop()}
})

test('failed prepared audio is handed to host once and never retried without its token',async()=>{
  const h=fixture({failedPreparation:true});const run=h.tick()
  try{
    await flush();h.synthesized();h.finish('ended');await run
    assert.equal(h.calls.length,2)
    assert.match(h.calls[1].options.preparationToken,/^narration:/)
    assert.equal(h.preparations.length,1)
    assert.equal(h.notes.length,1);assert.equal(h.delivered.length,1)
    assert.equal(h.chatter.status().count,1)
  }finally{h.stop()}
})

test('stop during an outstanding claim revokes its waiting token',async()=>{
  const h=fixture();const run=h.tick()
  try{
    await flush();h.finish('ended');await flush()
    assert.equal(h.calls.length,2,'second outlet is awaiting prepared audio')
    h.chatter.stop();await run
    assert.equal(h.cancelled.length,1)
    assert.equal(h.preparations[0].signal.aborted,true)
    assert.equal(h.notes.length,1)
  }finally{h.synthesized();h.stop()}
})
