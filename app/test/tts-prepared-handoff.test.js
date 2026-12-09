'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const speechScript = require('../src/shared/speech-script')

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
function implementation (name) {
  const start = new RegExp('^(?:  )?(?:async )?function ' + name + ' \\(', 'm').exec(source)
  assert.ok(start, 'Missing production function ' + name)
  const indent = source.slice(start.index).startsWith('  ') ? '  ' : ''
  const end = source.indexOf('\n' + indent + '}', start.index)
  assert.notEqual(end, -1)
  return source.slice(start.index, end + indent.length + 2)
}

function harness ({ leadPending = false } = {}) {
  const audio = [], captions = [], receipts = [], done = [], actions = [], synthesis = []
  const pending = []
  const assistantPlanCancellations = []
  let finishLead
  class FixtureAudio {
    constructor (url) { this.url = url; audio.push(this) }
    play () { return Promise.resolve() }
    pause () { this.paused = true }
  }
  const ctx = vm.createContext({
    Audio: FixtureAudio,
    window: { speechScript, replyText: require('../src/shared/reply-text'), aura: {
      speakReply: (...args) => { synthesis.push({ method: 'whole', args }); throw Error('Must not resynthesize prepared audio') },
      speakBatch: (...args) => { synthesis.push({ method: 'batch', args }); throw Error('Must not resynthesize prepared audio') },
      cancelSpeech: () => {},
      petVoiceDone: value => done.push(value)
    } },
    petHosted: true, readReply: true, askId: null,
    bubble: { hidden: true, getBoundingClientRect: () => ({ width: 100, height: 30 }) },
    document: { visibilityState: 'visible' }, requestAnimationFrame: fn => fn(),
    clearTimeout: () => {}, syncRoamHold: () => {}, bubbleKeep: () => {},
    setTalking: () => {},
    reportPetDelivery: (...args) => receipts.push(args),
    playActions: (acts, opts) => {
      actions.push(Array.from(acts))
      if (leadPending && opts?.source === 'say-lead') return new Promise(resolve => { finishLead = resolve })
      return Promise.resolve()
    },
    bubbleShow: text => {
      captions.push(text)
      ctx.bubble.hidden = false
      vm.runInContext('bubbleSeq++', ctx)
    },
    pending,
    onAssistantPlanCancel: () => assistantPlanCancellations.push('revoked'),
    console: { warn: () => {} }
  })
  const start = source.indexOf("        case 'say': {", source.indexOf('if (window.aura.onPetCmd)'))
  const end = source.indexOf("        case 'ask':", start)
  assert.ok(start > 0 && end > start)
  vm.runInContext(`
    let nowPlaying = null, voiceSettle = null, voiceSettleSeq = 0, voiceSettleFinal = true
    let spineTalkEnv = null, spineTalkAudio = null
    let readSeq = 0, curSaySeq = 0, speechRequestId = null, speechBatchCaptions = false
    let assistantSpeechCancel = onAssistantPlanCancel
    let bubbleSeq = 0, bubbleTimer = null, holdBubble = false, voiceBubbleOwner = 0
    const petDeliveryKeys = new Map(), speechCancelWaiters = new Set()
    let quiet = false
    function isQuiet () { return quiet }
    ${implementation('settleVoice')}
    ${implementation('playVoice')}
    ${implementation('stopVoice')}
    ${implementation('cancelSpeechPlayback')}
    ${implementation('cleanForSpeech')}
    ${implementation('splitSpeechScript')}
    ${implementation('speakReplyText')}
    ${implementation('bubbleHoldVoice')}
    const holdVoice = bubbleHoldVoice
    bubbleHoldVoice = (...args) => { const p = holdVoice(...args); pending.push(p); return p }
    globalThis.host = {
      say: async cmd => { switch(cmd.kind) { ${source.slice(start, end)} } },
      direct: speakReplyText,
      stop: cancelSpeechPlayback,
      setQuiet: value => { quiet = value }
    }
  `, ctx, { filename: 'production-prepared-renderer.js' })
  return { ctx, ...ctx.host, audio, captions, receipts, done, actions, synthesis, pending, assistantPlanCancellations, finishLead: () => finishLead() }
}

const voice = () => ({ url: 'prepared.wav', speed: 1.15, env: { values: [0.1, 0.3] }, caption: '准备好的译文。' })
const command = extra => ({ kind: 'say', seq: 10, deliveryKey: 'private-key', text: '準備した一言。', preparedVoice: voice(), ...extra })
const flush = () => new Promise(resolve => setImmediate(resolve))

test('prepared say uses its exact audio and only reveals its caption, inline action and receipt at real onplaying', async () => {
  const h = harness()
  await h.say(command({ vol: 0.25, inline: ['smile'] }))
  assert.deepEqual(h.synthesis, [])
  assert.ok(h.assistantPlanCancellations.length > 0, 'a new autonomous say revokes any previous main-chat speech plan')
  assert.equal(h.audio.length, 1)
  assert.equal(h.audio[0].url, 'prepared.wav')
  assert.equal(h.audio[0].playbackRate, 1.15)
  assert.equal(h.audio[0].volume, 0.25)
  assert.deepEqual(h.captions, [])
  assert.deepEqual(h.actions, [])
  assert.equal(h.receipts.some(r => r[1] === 'playback-started'), false)
  h.audio[0].onplaying()
  h.audio[0].onplaying()
  assert.deepEqual(h.captions, ['准备好的译文。'])
  assert.deepEqual(h.actions, [['smile']])
  assert.equal(h.receipts.filter(r => r[1] === 'playback-started').length, 1)
  h.audio[0].onended()
  await Promise.all(h.pending)
  assert.equal(h.done.length, 1)
  assert.equal(h.done[0].seq, 10)
  assert.equal(h.done[0].reason, 'ended')
  assert.deepEqual(h.synthesis, [])
})

test('prepared failure stays silent without another synthesis or system voice fallback', async () => {
  const h = harness()
  await h.say(command())
  h.audio[0].onerror()
  await Promise.all(h.pending)
  h.audio[0].onplaying()
  assert.deepEqual(h.captions, [])
  assert.deepEqual(h.synthesis, [])
  assert.equal(h.done.length, 1)
  assert.equal(h.done[0].reason, 'error')
  assert.equal(h.receipts.some(r => r[1] === 'playback-started'), false)
})

test('interruption before prepared audio opens cannot reveal a late caption or finish a newer say', async () => {
  const h = harness()
  await h.say(command())
  h.stop()
  await Promise.all(h.pending)
  await h.say(command({ seq: 11, preparedVoice: { url: 'new.wav', caption: '新的话。' } }))
  h.audio[0].onplaying()
  h.audio[0].onended()
  assert.deepEqual(h.captions, [])
  h.audio[1].onplaying()
  assert.deepEqual(h.captions, ['新的话。'])
  h.audio[1].onended()
  await Promise.all(h.pending)
  assert.deepEqual(h.done.map(x => [x.seq, x.reason]), [[10, 'interrupt'], [11, 'ended']])
  assert.deepEqual(h.synthesis, [])
})

test('prepared say cancelled during its lead animation never starts its audio afterwards', async () => {
  const h = harness({ leadPending: true })
  const pending = h.say(command({ lead: ['wave'] }))
  h.stop()
  h.finishLead()
  await pending
  assert.equal(h.audio.length, 0)
  assert.deepEqual(h.synthesis, [])
  assert.deepEqual(h.captions, [])
})

test('game danmaku route consumes prepared audio and inline onset through the same playback receipts', async () => {
  const h = harness()
  await h.say(command({ dm: true, inline: ['smile'] }))
  assert.equal(h.audio.length, 1)
  assert.deepEqual(h.actions, [])
  h.audio[0].onplaying()
  assert.deepEqual(h.actions, [['smile']])
  assert.deepEqual(h.captions, [])
  assert.equal(h.receipts.filter(r => r[1] === 'playback-started').length, 1)
  h.audio[0].onended()
  await flush()
  assert.equal(h.done[0].reason, 'ended')
  assert.deepEqual(h.synthesis, [])
})

test('missing prepared caption keeps the single-say display translation and action markers out of speech captions', async () => {
  const h = harness()
  const pending = h.direct('⟦act:wave⟧一言。', { seq: 3, preparedVoice: { url: 'ready.wav' }, display: '现有字幕', onCaption: text => h.captions.push(text) })
  h.audio[0].onplaying()
  assert.deepEqual(h.captions, ['现有字幕'])
  assert.deepEqual(h.actions, [['wave']])
  h.audio[0].onended()
  assert.equal(await pending, true)
  assert.deepEqual(h.synthesis, [])
})

test('malformed prepared capability fails closed rather than silently synthesizing the text again', async () => {
  const h = harness()
  const result = await h.direct('一言。', { seq: 3, preparedVoice: {} })
  assert.equal(result, false)
  assert.equal(h.audio.length, 0)
  assert.deepEqual(h.synthesis, [])
  assert.equal(h.receipts.some(r => r[1] === 'failed'), true)
})

test('a prepared audio for multiple sentences cannot expose its unspoken tail or resynthesize the full text', async () => {
  const h = harness()
  await h.say(command({ text: '最初の一言。続きはまだ話していない。', inline: ['smile'] }))
  await Promise.all(h.pending)
  assert.equal(h.audio.length, 0)
  assert.deepEqual(h.captions, [])
  assert.deepEqual(h.actions, [])
  assert.deepEqual(h.synthesis, [])
  assert.equal(h.receipts.some(r => r[1] === 'failed'), true)
})

test('a prepared audio with a mid-sentence action boundary must be split by the host before handoff', async () => {
  const h = harness()
  const result = await h.direct('前半⟦act:wave⟧後半。', { seq: 3, preparedVoice: voice() })
  assert.equal(result, false)
  assert.equal(h.audio.length, 0)
  assert.deepEqual(h.captions, [])
  assert.deepEqual(h.actions, [])
  assert.deepEqual(h.synthesis, [])
})
