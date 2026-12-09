'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const speechSession = require('../src/main/companion/speechSession')

const root = path.resolve(__dirname, '..')
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer/overlay/pet.js'), 'utf8')

function productionFunction (source, name) {
  const match = new RegExp('^(?:async )?function ' + name + '\\s*\\(', 'm').exec(source)
  assert.ok(match, 'Missing production function ' + name)
  const end = source.indexOf('\n}', match.index)
  assert.notEqual(end, -1, 'Missing closing brace for ' + name)
  return source.slice(match.index, end + 2)
}

function speechClientHarness () {
  const listeners = new Set()
  const calls = []
  const captions = []
  const actions = []
  const plays = []
  const playbacks = []
  const credits = []
  const deliveries = []
  const timers = new Set()
  const owner = { senderId: 77, requestId: 'reply-41' }
  const currentScope = { roleId: 'role-a', workspace: '/workspace/a', configFingerprint: 'voice-config-a' }
  const sessionController = speechSession.createController({
    currentScope: () => currentScope,
    makeSessionId: () => 'session-a',
    startBatch: async (segments, actualOwner, sessionId) => {
      calls.push(['batch', segments, actualOwner.senderId, actualOwner.requestId, sessionId])
      const batch = { ok: true, id: 19, count: segments.length, sessionId }
      setImmediate(() => {
        for (const listener of [...listeners]) listener({ id: batch.id, sessionId: 'wrong-session', i: 0, url: 'wrong-session.wav' })
        for (let i = 0; i < segments.length; i++) {
          for (const listener of [...listeners]) listener({ id: batch.id, sessionId, i, url: 'segment-' + i + '.wav' })
        }
      })
      return batch
    }
  })
  const context = vm.createContext({
    window: { aura: {
      onSpeakSeg: callback => { listeners.add(callback); return () => listeners.delete(callback) },
      openSpeechSession: async requestId => {
        const result = sessionController.open({ ...owner, requestId })
        calls.push(['open', requestId, result])
        return result
      },
      appendSpeechSession: async (sessionId, index, segment, previousPrefixSha256, requestId) => {
        const result = sessionController.append({ ...owner, requestId }, sessionId, index, segment, previousPrefixSha256)
        calls.push(['append', sessionId, index, segment, previousPrefixSha256, requestId, result])
        return result
      },
      sealSpeechSession: async (sessionId, finalCount, finalPrefixSha256, requestId) => {
        calls.push(['seal', sessionId, finalCount, finalPrefixSha256, requestId])
        const result = await sessionController.seal({ ...owner, requestId }, sessionId, finalCount, finalPrefixSha256)
        calls.push(['sealed', result])
        return result
      },
      // The legacy entry point remains visible so the test can assert it is no
      // longer used by the confirmed full-text session path.
      speakBatch: async (segments, requestId) => { calls.push(['legacy-batch', segments, requestId]); return { ok: false } },
      cancelSpeech: requestId => calls.push(['cancel', requestId]),
      speakBatchProgress: (id, i, requestId, sessionId) => credits.push({ id, i, requestId, sessionId })
    } },
    setTimeout: (callback, delay) => { const timer = { callback, delay }; timers.add(timer); return timer },
    clearTimeout: timer => timers.delete(timer),
    playActions: value => actions.push(Array.from(value)),
    reportPetDelivery: (...args) => deliveries.push(args),
    onCaption: (text, i) => captions.push({ text, i }),
    playVoice: (url, _speed, _volume, _env, delivery) => {
      plays.push(url)
      return new Promise(resolve => playbacks.push({ delivery, open: () => delivery.onStart?.(), finish: () => resolve({ completed: true }) }))
    },
    stopVoice: () => {}
  })

  vm.runInContext(`
    let readSeq = 7
    let speechRequestId = 'reply-41'
    let speechBatchCaptions = false
    const speechCancelWaiters = new Set()
    ${productionFunction(rendererSource, 'speakScriptBatch')}
    globalThis.run = script => speakScriptBatch(script, 1, readSeq, 41, speechRequestId, onCaption)
  `, context, { filename: 'production-confirmed-speech-session.js' })

  return { run: context.run, calls, captions, actions, plays, playbacks, credits, deliveries, timers }
}

function controllerHarness ({ scope = { roleId: 'role-a', workspace: '/workspace/a', configFingerprint: 'config-a' }, startBatch = async segments => ({ ok: true, count: segments.length }) } = {}) {
  let serial = 0
  let current = { ...scope }
  const controller = speechSession.createController({
    currentScope: () => current,
    makeSessionId: () => 'unit-' + (++serial),
    startBatch
  })
  return { controller, current: value => { current = { ...value } } }
}

test('confirmed full-text playback uses one open/append/seal session and preserves real onplaying order', async () => {
  const h = speechClientHarness()
  const script = [
    { say: '第一句。', acts: ['wave'] },
    { say: '第二句。', acts: [] }
  ]

  const running = h.run(script)
  for (let i = 0; i < 6 && !h.playbacks.length; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(h.plays, ['segment-0.wav'])
  assert.deepEqual(h.captions, [], 'prepared audio does not reveal the caption before real onplaying')
  assert.deepEqual(h.actions, [])
  assert.deepEqual(h.credits, [])
  h.playbacks[0].open()
  assert.deepEqual(h.captions, [{ text: '第一句。', i: 0 }])
  assert.deepEqual(h.actions, [['wave']])
  assert.equal(h.credits[0].i, 0)
  h.playbacks[0].finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(h.plays, ['segment-0.wav', 'segment-1.wav'])
  assert.equal(h.captions.length, 1)
  h.playbacks[1].open()
  assert.deepEqual(h.captions, [{ text: '第一句。', i: 0 }, { text: '第二句。', i: 1 }])
  h.playbacks[1].finish()
  assert.equal(await running, true)
  assert.deepEqual(h.calls.map(call => call[0]), ['open', 'append', 'append', 'seal', 'batch', 'sealed'])
  assert.equal(h.calls[1][2], 0)
  assert.equal(h.calls[1][3].say, script[0].say)
  assert.equal(h.calls[2][2], 1)
  assert.equal(h.calls[2][3].say, script[1].say)
  assert.equal(h.calls[1][4], h.calls[0][2].prefixSha256)
  assert.equal(h.calls[2][4], h.calls[1][6].prefixSha256)
  assert.equal(h.calls[3][2], script.length)
  assert.equal(h.calls[3][3], h.calls[2][6].prefixSha256)
  assert.deepEqual(h.calls[4][1], script.map(segment => segment.say))
  assert.equal(h.calls[4][4], 'session-a')
  assert.deepEqual(h.plays, ['segment-0.wav', 'segment-1.wav'])
  assert.deepEqual(h.actions, [['wave']])
  assert.deepEqual(h.credits, [
    { id: 19, i: 0, requestId: 'reply-41', sessionId: 'session-a' },
    { id: 19, i: 1, requestId: 'reply-41', sessionId: 'session-a' }
  ])
  assert.deepEqual(h.captions, [
    { text: '第一句。', i: 0 },
    { text: '第二句。', i: 1 }
  ])
  assert.equal(h.calls.some(call => call[0] === 'legacy-batch'), false)
})

test('session host rejects gaps, stale prefix, changed duplicate, owner drift and scope drift', async () => {
  const h = controllerHarness()
  const owner = { senderId: 9, requestId: 'r' }
  const opened = h.controller.open(owner)
  assert.equal(opened.ok, true)
  assert.equal(h.controller.append(owner, opened.sessionId, 1, { say: 'gap', acts: [] }, opened.prefixSha256).ok, false)

  const first = { say: 'one', acts: ['wave'] }
  const a0 = h.controller.append(owner, opened.sessionId, 0, first, opened.prefixSha256)
  assert.equal(a0.ok, true)
  const replay = h.controller.append(owner, opened.sessionId, 0, first, opened.prefixSha256)
  assert.equal(replay.ok, true); assert.equal(replay.duplicate, true); assert.equal(replay.prefixSha256, a0.prefixSha256)
  assert.equal(h.controller.append(owner, opened.sessionId, 0, { say: 'changed', acts: ['wave'] }, opened.prefixSha256).reason, 'append-conflict')
  assert.equal(h.controller.append(owner, opened.sessionId, 1, { say: 'two', acts: [] }, 'wrong-prefix').ok, false)
  assert.equal(h.controller.append({ senderId: 10, requestId: 'r' }, opened.sessionId, 1, { say: 'two', acts: [] }, a0.prefixSha256).stale, true)
  const a1 = h.controller.append(owner, opened.sessionId, 1, { say: 'two', acts: [] }, a0.prefixSha256)
  assert.equal(a1.ok, true)

  h.current({ roleId: 'role-a', workspace: '/workspace/changed', configFingerprint: 'config-a' })
  assert.equal((await h.controller.seal(owner, opened.sessionId, 2, a1.prefixSha256)).stale, true)
})

test('cancel before seal blocks synthesis and bounded append fails without dropping the valid prefix', async () => {
  let batches = 0
  const h = controllerHarness({ startBatch: async segments => { batches++; return { ok: true, count: segments.length } } })
  const owner = { senderId: 12, requestId: 'r-cancel' }
  const cancelled = h.controller.open(owner)
  const a0 = h.controller.append(owner, cancelled.sessionId, 0, { say: 'keep', acts: [] }, cancelled.prefixSha256)
  assert.equal(a0.ok, true)
  assert.equal(h.controller.cancelOwner(owner, 'user-interrupt'), 1)
  assert.equal((await h.controller.seal(owner, cancelled.sessionId, 1, a0.prefixSha256)).stale, true)
  assert.equal(batches, 0)

  const bounded = h.controller.open({ senderId: 13, requestId: 'r-long' })
  let prefix = bounded.prefixSha256
  for (let i = 0; i < 16; i++) {
    const result = h.controller.append({ senderId: 13, requestId: 'r-long' }, bounded.sessionId, i, { say: 'x'.repeat(2000), acts: [] }, prefix)
    assert.equal(result.ok, true)
    prefix = result.prefixSha256
  }
  const overflow = h.controller.append({ senderId: 13, requestId: 'r-long' }, bounded.sessionId, 16, { say: 'x', acts: [] }, prefix)
  assert.equal(overflow.fallback, true)
  assert.equal(h.controller.inspect(bounded.sessionId).count, 16)
  const final = await h.controller.seal({ senderId: 13, requestId: 'r-long' }, bounded.sessionId, 16, prefix)
  assert.equal(final.count, 16, 'more than twelve segments remain intact')
  assert.equal(batches, 1)
})

test('dynamic open cancelled while awaiting its batch handshake cannot revive when the handshake arrives', async () => {
  let releaseBatch
  const cancelled = []
  const owner = { senderId: 20, requestId: 'dynamic-open-race' }
  const controller = speechSession.createController({
    currentScope: () => ({ roleId: 'role-a', workspace: '/workspace/a', configFingerprint: 'config-a' }),
    makeSessionId: () => 'dynamic-open-race-session',
    startBatch: async segments => ({ ok: true, count: segments.length }),
    startDynamicBatch: () => new Promise(resolve => { releaseBatch = resolve }),
    appendDynamicBatch: () => true,
    sealDynamicBatch: () => ({ ok: true }),
    cancelDynamicBatch: (batch, reason) => cancelled.push({ batch, reason })
  })
  const pending = controller.openDynamic(owner)
  assert.equal(controller.inspect('dynamic-open-race-session').status, 'opening')
  assert.equal(controller.cancelOwner(owner, 'renderer-cancelled'), 1)
  releaseBatch({ ok: true, id: 82, sessionId: 'dynamic-open-race-session' })
  const result = await pending
  assert.equal(result.stale, true)
  assert.deepEqual(cancelled, [{ batch: { ok: true, id: 82, sessionId: 'dynamic-open-race-session' }, reason: 'open-became-stale' }])
  assert.equal(controller.inspect('dynamic-open-race-session').status, 'cancelled')
})

test('pruning an expired dynamic staging session cancels the parked batch before removing its ledger', async () => {
  let now = 1000
  const cancelled = []
  let serial = 0
  const controller = speechSession.createController({
    currentScope: () => ({ roleId: 'role-a', workspace: '/workspace/a', configFingerprint: 'config-a' }),
    makeSessionId: () => 'dynamic-expire-' + (++serial),
    now: () => now,
    startBatch: async segments => ({ ok: true, count: segments.length }),
    startDynamicBatch: async (_owner, sessionId) => ({ ok: true, id: serial, sessionId }),
    appendDynamicBatch: () => true,
    sealDynamicBatch: () => ({ ok: true }),
    cancelDynamicBatch: (batch, reason) => cancelled.push({ batch, reason })
  })
  const owner = { senderId: 21, requestId: 'dynamic-expired' }
  const opened = await controller.openDynamic(owner)
  assert.equal(opened.ok, true)
  now += 5 * 60 * 1000 + 1
  const next = controller.open({ senderId: 22, requestId: 'next-session' })
  assert.equal(next.ok, true)
  assert.deepEqual(cancelled, [{ batch: { ok: true, id: 1, sessionId: opened.sessionId }, reason: 'session-expired' }])
  assert.equal(controller.inspect(opened.sessionId), null)
})
