'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(process.env.CAPTION_TEST_BEFORE || path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
function extract (name) {
  const start = source.indexOf('function ' + name + ' (')
  assert.ok(start >= 0)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}
function harness () {
  const audio = []
  const talking = []
  const receipts = []
  class FixtureAudio {
    constructor (url) { this.url = url; audio.push(this) }
    play () { return Promise.resolve() }
    pause () { this.paused = true }
  }
  const ctx = vm.createContext({
    Audio: FixtureAudio,
    window: { aura: { petVoiceDone: p => receipts.push({ done: p }) } },
    reportPetDelivery: (seq, phase) => receipts.push({ seq, phase }),
    setTalking: on => talking.push(on)
  })
  vm.runInContext(`
    let nowPlaying = null, voiceSettle = null, voiceSettleSeq = 0, voiceSettleFinal = true
    let spineTalkEnv = null, spineTalkAudio = null
    ${extract('settleVoice')}
    ${extract('playVoice')}
    ${extract('stopVoice')}
    globalThis.host = { playVoice, stopVoice }
  `, ctx)
  return { ...ctx.host, audio, talking, receipts }
}

test('captions, mouth and playback receipt wait for onplaying, and resume events do not repeat them', async () => {
  const h = harness()
  let shown = 0
  const pending = h.playVoice('first.wav', 1, 1, null, { seq: 7, onStart: () => shown++ })
  await Promise.resolve()
  assert.equal(shown, 0)
  assert.deepEqual(h.talking, [])
  assert.deepEqual(h.receipts, [])
  h.audio[0].onplaying()
  h.audio[0].onplaying()
  assert.equal(shown, 1)
  assert.deepEqual(h.talking, [true])
  assert.deepEqual(h.receipts, [{ seq: 7, phase: 'playback-started' }])
  h.audio[0].onended()
  await pending
  assert.deepEqual(h.talking, [true, false])
  assert.equal(h.receipts.filter(r => r.phase === 'playback-finished').length, 1)
})

test('audio failure before opening never reveals speech or records playback-started', async () => {
  const h = harness()
  let shown = 0
  const pending = h.playVoice('broken.wav', 1, 1, null, { seq: 8, onStart: () => shown++ })
  h.audio[0].onerror()
  await pending
  h.audio[0].onplaying()
  assert.equal(shown, 0)
  assert.ok(!h.talking.includes(true))
  assert.equal(h.receipts.filter(r => r.phase === 'playback-started').length, 0)
  assert.equal(h.receipts.filter(r => r.phase === 'failed').length, 1)
})

test('stopped audio cannot reveal a stale caption or affect a newer voice', async () => {
  const h = harness()
  const shown = []
  const old = h.playVoice('old.wav', 1, 1, null, { seq: 9, onStart: () => shown.push('old') })
  h.stopVoice()
  await old
  const fresh = h.playVoice('new.wav', 1, 1, null, { seq: 10, onStart: () => shown.push('new') })
  h.audio[0].onplaying()
  h.audio[0].onended()
  assert.deepEqual(shown, [])
  h.audio[1].onplaying()
  assert.deepEqual(shown, ['new'])
  h.audio[1].onended()
  await fresh
})

function bubbleHarness ({ voiceOn = true } = {}) {
  let complete
  let requested
  const shown = [], receipts = [], keep = []
  const ctx = vm.createContext({
    bubble: { hidden: true }, clearTimeout: () => {}, syncRoamHold: () => {},
    readReply: voiceOn, isQuiet: () => false, petHosted: true,
    bubbleShow: text => { shown.push(text); ctx.bubble.hidden = false; vm.runInContext('bubbleSeq++', ctx) },
    bubbleKeep: ms => keep.push(ms),
    reportPetDelivery: (...args) => receipts.push(args),
    speakReplyText: (text, opts) => { requested = opts; return new Promise(resolve => { complete = resolve }) }
  })
  const start = source.indexOf('  async function bubbleHoldVoice (')
  assert.ok(start >= 0)
  const implementation = source.slice(start, source.indexOf('\n  }', start) + 4)
  const micCatchStart = source.indexOf("      petDiagOnce('vp-mic-err'")
  assert.ok(micCatchStart >= 0)
  const micCatch = source.slice(micCatchStart, source.indexOf('\n    }', micCatchStart))
  ctx.mic = { title: '' }
  ctx.petDiagOnce = () => {}
  vm.runInContext(`let bubbleSeq = 0, voiceBubbleOwner = 0, bubbleTimer = null, holdBubble = false;
    ${implementation}
    globalThis.start = bubbleHoldVoice
    globalThis.invalidate = () => bubbleSeq++
    globalThis.micFailure = () => { const e = { message: 'Permission denied' }; let on = false; ${micCatch} }
  `, ctx)
  return { ctx, shown, receipts, keep, start: ctx.start, complete: () => complete(true), reveal: text => requested.onCaption(text) }
}

test('the speech bubble waits for its caption callback and never reveals an unspoken tail', async () => {
  const h = bubbleHarness()
  const pending = h.start('first. unspoken tail.', { display: '完整译文' })
  assert.equal(h.ctx.bubble.hidden, true)
  assert.deepEqual(h.shown, [])
  h.reveal('当前句译文')
  assert.deepEqual(h.shown, ['当前句译文'])
  h.complete()
  await pending
  assert.deepEqual(h.shown, ['当前句译文'], 'a partial failure never dumps the unsaid remainder into the bubble')
})

test('entirely failed direct replies remain readable, while autonomous prefetch failures preserve delivery', async () => {
  const direct = bubbleHarness()
  const reply = direct.start('complete answer', { display: '完整回答' })
  direct.complete()
  await reply
  assert.deepEqual(direct.shown, ['完整回答'])
  const proactive = bubbleHarness()
  let displayed = 0
  const candidate = proactive.start('activity return', { seq: 17, onDisplayed: () => displayed++ })
  proactive.complete()
  await candidate
  assert.deepEqual(proactive.shown, [])
  assert.equal(displayed, 0)
})

test('an invalidated bubble ignores a delayed caption and does not schedule its own fade', async () => {
  const h = bubbleHarness()
  const pending = h.start('old answer')
  h.ctx.invalidate()
  h.reveal('late old caption')
  h.complete()
  await pending
  assert.deepEqual(h.shown, [])
  assert.deepEqual(h.keep, [])
})

test('microphone failure preserves pending and playing speech captions, then remains visible when idle', async () => {
  const h = bubbleHarness()
  const pending = h.start('two sentences', { seq: 18 })
  h.ctx.micFailure()
  assert.deepEqual(h.shown, [], 'diagnostics must not reveal a bubble before speech')
  assert.equal(h.ctx.mic.title, '⚠ 麦克风不可用: Permission denied')
  h.reveal('first caption')
  h.ctx.micFailure()
  h.reveal('second caption')
  assert.deepEqual(h.shown, ['first caption', 'second caption'])
  h.complete()
  await pending
  h.ctx.micFailure()
  assert.deepEqual(h.shown, ['first caption', 'second caption', '⚠ 麦克风不可用: Permission denied'])
})

test('a microphone error after a new bubble cannot revive the previous speech', async () => {
  const h = bubbleHarness()
  const pending = h.start('stale speech')
  h.ctx.invalidate()
  h.ctx.micFailure()
  h.reveal('stale caption')
  h.complete()
  await pending
  assert.deepEqual(h.shown, ['⚠ 麦克风不可用: Permission denied'])
})

test('voice-off text delivery remains visible without requesting speech', async () => {
  const h = bubbleHarness({ voiceOn: false })
  let displayed = 0
  await h.start('original', { display: '字幕', seq: 9, onDisplayed: () => displayed++ })
  assert.deepEqual(h.shown, ['字幕'])
  assert.equal(displayed, 1)
})

function sayHarness ({ leadPending = false } = {}) {
  let finishLead
  let voiceOptions
  const voices = [], actions = [], receipts = []
  const ctx = vm.createContext({
    petHosted: true, readReply: true, askId: null,
    bubble: { hidden: false, getBoundingClientRect: () => ({ width: 100, height: 30 }) },
    document: { visibilityState: 'visible' }, requestAnimationFrame: callback => callback(),
    reportPetDelivery: (...p) => receipts.push(p),
    playActions: (a, opts) => {
      actions.push(a)
      if (leadPending && opts?.source === 'say-lead') return new Promise(resolve => { finishLead = resolve })
      return Promise.resolve()
    },
    bubbleHoldVoice: (text, opts) => { voices.push(text); voiceOptions = opts },
    bubbleShow: () => {}, bubbleKeep: () => {}
  })
  const start = source.indexOf("        case 'say': {", source.indexOf('if (window.aura.onPetCmd)'))
  const end = source.indexOf("        case 'ask':", start)
  assert.ok(start > 0 && end > start)
  vm.runInContext(`
    let readSeq = 0, curSaySeq = 0
    const petDeliveryKeys = new Map()
    function cancelSpeechPlayback () { readSeq++ }
    globalThis.interrupt = cancelSpeechPlayback
    globalThis.say = async cmd => { switch (cmd.kind) { ${source.slice(start, end)} } }
  `, ctx)
  return { ctx, voices, actions, receipts, say: ctx.say, finishLead: () => finishLead(), open: () => voiceOptions.onDisplayed() }
}

test('a say cancelled while its lead animation awaits cannot create a fresh speech request afterwards', async () => {
  const h = sayHarness({ leadPending: true })
  const pending = h.say({ kind: 'say', seq: 21, text: 'old line', lead: ['wave'], inline: ['smile'] })
  assert.equal(h.actions.length, 1)
  h.ctx.interrupt()
  h.finishLead()
  await pending
  assert.deepEqual(h.voices, [])
  assert.deepEqual(h.actions, [['wave']])
  assert.ok(h.receipts.some(p => p[1] === 'interrupted'))
})

test('pet_say inline actions wait for the opening callback and run once across subtitle updates', async () => {
  const h = sayHarness()
  await h.say({ kind: 'say', seq: 22, text: 'line', inline: ['smile'] })
  assert.deepEqual(h.voices, ['line'])
  assert.deepEqual(h.actions, [], 'queuing speech must not perform inline actions')
  h.open()
  h.open()
  assert.deepEqual(h.actions, [['smile']])
})
