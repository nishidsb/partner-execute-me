'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { create: createAudit } = require('../src/main/companion/expressionDelivery')
const { delivered: deliverActivityReturn } = require('../src/main/companion/activityReturn')

// Execute the entire production bridge. Only its external transports, store and
// clock are fixtures; receipt validation and both watchdogs are the real code.
function fixture () {
  let now = 1000000
  let timerId = 0
  let context = 'role-a:workspace-a'
  const timers = new Map()
  const commands = []
  const audit = createAudit({ now: () => now })
  const hooks = []
  const mod = { exports: {} }
  class ClockDate extends Date { static now () { return now } }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __dirname: path.resolve(__dirname, '../src/main'),
    Date: ClockDate,
    setTimeout: (fn, ms) => {
      const timer = { id: ++timerId, at: now + Math.max(0, Number(ms) || 0), fn, unref () {} }
      timers.set(timer.id, timer)
      return timer
    },
    clearTimeout: timer => timers.delete(timer?.id),
    require: name => {
      if (name === './store') return { get: () => ({ global: { companion: {} } }) }
      if (name === './logger') return { log: () => {} }
      if (name === './danmaku') return { isOn: () => false }
      if (name === './companion/presenceClaims') return { claimsReturn: () => false }
      if (name === './companion/expressionDelivery') return { singleton: audit }
      if (name === 'electron') return null
      return require(name)
    }
  }
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/main/petBridge.js'), 'utf8'), sandbox, { filename: 'petBridge.js' })
  const bridge = mod.exports
  bridge.attach({ bcast: (channel, command) => { if (channel === 'pet:cmd') commands.push(command) } })
  bridge.setContinuity({ userSleepActive: () => false, outputContext: () => context })
  bridge.onVoiceLifecycle(event => hooks.push({ ...event }))
  function advance (ms) {
    const until = now + ms
    for (;;) {
      const next = [...timers.values()].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!next) break
      now = next.at
      timers.delete(next.id)
      next.fn()
    }
    now = until
  }
  function say (options = {}) {
    const pending = bridge.invoke('pet_say', { script: 'これは自分の草稿についての一言。', speech: true, awaitDisplay: true, ...options })
    return { pending, command: commands.at(-1) }
  }
  function ack (command, phase, reason = 'delivered', extra = {}) {
    return bridge.deliveryAck({ seq: command.seq, deliveryKey: command.deliveryKey, phase, reason, ...extra })
  }
  return { bridge, audit, hooks, say, ack, advance, setContext: value => { context = value } }
}

async function isPending (promise) {
  let settled = false
  promise.then(() => { settled = true })
  await Promise.resolve()
  await Promise.resolve()
  return !settled
}

test('a valid renderer handshake preserves a slow local synthesis without claiming display or speech', async () => {
  const f = fixture(), run = f.say()
  f.advance(1000)
  assert.equal(f.ack(run.command, 'speech-requested'), true)
  f.advance(20000)
  assert.equal(await isPending(run.pending), true, '20s synthesis exceeds transport timeout but is still preparing')
  assert.equal(f.bridge.deliveryStatus(run.command.seq).displayed, false)
  assert.equal(f.bridge.deliveryStatus(run.command.seq).playbackStarted, false)
  assert.equal(f.bridge.voiceStats().phase, 'preparing')
  assert.equal(f.bridge.voiceStats().voiceDoneSeq, 0)
  assert.equal(f.hooks.some(event => event.audible), false)
  assert.equal(deliverActivityReturn({ receipt: f.bridge.deliveryStatus(run.command.seq) }), false, 'prefetch/handshake cannot consume an activity return')
  f.advance(80000)
  assert.equal(f.bridge.speaking(), true, 'the old 90s watchdog cannot close a valid preparation')
  assert.equal(f.bridge.voiceStats().voiceDoneSeq, 0)
  f.ack(run.command, 'playback-started')
  const receipt = await run.pending
  assert.equal(receipt.playbackStarted, true)
  assert.equal(receipt.displayed, false, 'audio onset is a separate fact from painted text')
  assert.equal(f.bridge.voiceStats().phase, 'playing')
  assert.equal(f.hooks.at(-1).audible, true)
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.speaking(), false)
})

test('dynamic v2 playback receipts keep an open tail alive and settle only after sealed final count', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'speech-requested')
  assert.equal(f.ack(run.command, 'playback-started', 'delivered', { dynamic: true, sessionId: 'dyn-1', segmentIndex: 0, segmentCount: null }), true)
  assert.equal(f.bridge.deliveryStatus(run.command.seq).dynamic, true)
  assert.equal(f.bridge.voiceDone({ seq: run.command.seq, dynamic: true, sessionId: 'dyn-1', finalCount: 2, reason: 'ended' }), false, 'cannot finish before final frontier')
  assert.equal(f.ack(run.command, 'playback-started', 'delivered', { dynamic: true, sessionId: 'dyn-1', segmentIndex: 2, segmentCount: null }), false, 'dynamic onplaying credits are strictly contiguous')
  assert.equal(f.ack(run.command, 'playback-started', 'delivered', { dynamic: true, sessionId: 'dyn-1', segmentIndex: 1, segmentCount: null }), true)
  assert.equal(f.bridge.voiceDone({ seq: run.command.seq, dynamic: true, sessionId: 'dyn-1', finalCount: 2, reason: 'ended' }), true)
  assert.equal(f.bridge.voiceDone({ seq: run.command.seq, dynamic: true, sessionId: 'dyn-1', finalCount: 2, reason: 'ended' }), false, 'duplicate dynamic completion is rejected')
  assert.equal(f.bridge.speaking(), false)
})

test('an absent renderer handshake still fails transport at 4.5s', async () => {
  const f = fixture(), run = f.say()
  f.advance(4499)
  assert.equal(await isPending(run.pending), true)
  f.advance(1)
  const receipt = await run.pending
  assert.equal(receipt.displayed, false)
  assert.equal(receipt.playbackStarted, false)
  assert.equal(receipt.reason, 'transport-failed')
  assert.equal(f.bridge.speaking(), false)
  assert.equal(deliverActivityReturn({ receipt }), false)
})

test('repeated speech-requested receipts cannot extend the one bounded preparation window', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'speech-requested')
  const deadline = f.bridge.voiceStats().deadline
  f.advance(239999)
  assert.equal(await isPending(run.pending), true)
  assert.equal(f.ack(run.command, 'speech-requested'), true)
  assert.equal(f.bridge.voiceStats().deadline, deadline)
  f.advance(1)
  const receipt = await run.pending
  assert.equal(receipt.displayed, false)
  assert.equal(receipt.playbackStarted, false)
  assert.equal(receipt.reason, 'timeout')
  assert.equal(f.bridge.speaking(), false)
  assert.equal(f.audit.status().counts['speech-requested'], 1)
  assert.equal(f.audit.status().counts['playback-started'] || 0, 0)
  assert.equal(deliverActivityReturn({ receipt }), false)
})

test('wrong delivery keys and changed role context cannot upgrade transport into preparation', async () => {
  for (const invalid of ['key', 'context']) {
    const f = fixture(), run = f.say()
    if (invalid === 'context') f.setContext('role-b:workspace-b')
    assert.equal(f.ack(run.command, 'speech-requested', 'delivered', invalid === 'key' ? { deliveryKey: 'wrong' } : {}), false)
    f.advance(4500)
    const receipt = await run.pending
    assert.equal(receipt.reason, 'transport-failed')
    assert.equal(receipt.speechRequested, undefined)
  }
})

test('an older command handshake does not keep its display waiter or the current voice alive', async () => {
  const f = fixture(), old = f.say(), current = f.say()
  const currentDeadline = f.bridge.voiceStats().deadline
  f.ack(old.command, 'speech-requested')
  assert.equal(f.bridge.voiceStats().deadline, currentDeadline)
  assert.equal(f.bridge.voiceStats().phase, 'transport')
  f.advance(4500)
  assert.equal((await old.pending).reason, 'transport-failed')
  assert.equal((await current.pending).reason, 'transport-failed')
})

test('text-only speech-requested does not extend the short display transport timeout', async () => {
  const f = fixture(), run = f.say({ speech: false })
  f.ack(run.command, 'speech-requested')
  f.advance(4500)
  assert.equal((await run.pending).reason, 'transport-failed')
  assert.equal(f.bridge.voiceStats().lastSpeakSeq, 0)
})

for (const phase of ['failed', 'interrupted']) {
  test(phase + ' during preparation promptly fails display and never consumes the activity', async () => {
    const f = fixture(), run = f.say()
    f.ack(run.command, 'speech-requested')
    f.advance(20000)
    const reason = phase === 'failed' ? 'tts-failed' : 'interrupt'
    f.ack(run.command, phase, reason)
    const receipt = await run.pending
    assert.equal(receipt.reason, reason)
    assert.equal(receipt.displayed, false)
    assert.equal(receipt.playbackStarted, false)
    assert.equal(f.bridge.speaking(), false)
    assert.equal(deliverActivityReturn({ receipt }), false)
    assert.equal(f.bridge.voiceStats().lastEvent.type, phase === 'failed' ? 'fail' : 'interrupt')
  })
}

test('voice-off still permits a real painted text receipt and display alone does not claim playback', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'failed', 'voice-off')
  assert.equal(await isPending(run.pending), true)
  f.ack(run.command, 'displayed')
  const receipt = await run.pending
  assert.equal(receipt.displayed, true)
  assert.equal(receipt.playbackStarted, false)
  assert.equal(f.hooks.some(event => event.audible), false)
})

test('a late preparation receipt cannot replace the watchdog once actual playback has begun', async () => {
  const f = fixture(), run = f.say()
  f.advance(1000)
  f.ack(run.command, 'playback-started')
  await run.pending
  const deadline = f.bridge.voiceStats().deadline
  f.advance(1000)
  f.ack(run.command, 'speech-requested')
  assert.equal(f.bridge.voiceStats().phase, 'playing')
  assert.equal(f.bridge.voiceStats().deadline, deadline)
  f.advance(89000)
  assert.equal(f.bridge.speaking(), false)
  assert.equal(f.bridge.voiceStats().lastEvent.type, 'timeout')
})

test('missing or future voice completion identities cannot clear a current preparation', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'speech-requested')
  const deadline = f.bridge.voiceStats().deadline
  assert.equal(f.bridge.voiceDone({ reason: 'error' }), false)
  assert.equal(f.bridge.voiceDone({ seq: run.command.seq + 1, reason: 'error' }), false)
  assert.equal(f.bridge.voiceStats().deadline, deadline)
  assert.equal(f.bridge.voiceStats().phase, 'preparing')
  assert.equal(await isPending(run.pending), true)
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'error' })
  const receipt = await run.pending
  assert.equal(receipt.reason, 'tts-failed')
  assert.equal(receipt.displayed, false)
  assert.equal(receipt.playbackStarted, false)
})

test('real increasing batch segments keep a long utterance alive without duplicate delivery accounting', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'speech-requested')
  f.advance(20000)
  f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 0, segmentCount: 3 })
  const receipt = await run.pending
  assert.equal(receipt.playbackStarted, true)
  for (const segmentIndex of [1, 2]) {
    f.advance(80000)
    assert.equal(f.bridge.speaking(), true)
    f.ack(run.command, 'playback-started', 'delivered', { segmentIndex, segmentCount: 3 })
    assert.equal(f.bridge.voiceStats().phase, 'playing')
    assert.equal(f.bridge.deliveryStatus(run.command.seq).segmentIndex, segmentIndex)
  }
  assert.equal(f.bridge.speaking(), true, '180s since dispatch, but each actual new segment made progress')
  assert.equal(f.audit.status().counts['playback-started'], 1, 'progress does not book another delivered/said phase')
  assert.equal(f.bridge.deliveryStatus(run.command.seq).phases.filter(phase => phase === 'playback-started').length, 1)
  assert.equal(f.hooks.at(-1).segmentIndex, 2)
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.speaking(), false)
  assert.equal(f.bridge.voiceStats().lastEvent.type, 'done')
  f.advance(100000)
  assert.equal(f.bridge.voiceStats().lastEvent.type, 'done', 'final completion clears the renewed watchdog')
})

test('duplicate, old, malformed, changed-count and wrong-identity onplaying cannot renew a batch', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 1, segmentCount: 3 })
  await run.pending
  const deadline = f.bridge.voiceStats().deadline
  f.advance(89000)
  for (const details of [
    { segmentIndex: 1, segmentCount: 3 },
    { segmentIndex: 0, segmentCount: 3 },
    { segmentIndex: 2, segmentCount: 4 },
    { segmentIndex: 2.5, segmentCount: 3 },
    { segmentIndex: -1, segmentCount: 3 },
    { segmentIndex: 3, segmentCount: 3 },
    { segmentIndex: 2, segmentCount: 513 },
    { segmentIndex: 0, segmentCount: 0 },
    { segmentIndex: '2', segmentCount: 3 },
    { segmentIndex: 2, segmentCount: 3, deliveryKey: 'wrong' },
    { segmentIndex: 2, segmentCount: 3, seq: run.command.seq + 1 }
  ]) {
    f.ack(run.command, 'playback-started', 'delivered', details)
    assert.equal(f.bridge.voiceStats().deadline, deadline)
  }
  f.ack(run.command, 'speech-requested', 'delivered', { segmentIndex: 2, segmentCount: 3 })
  assert.equal(f.ack(run.command, 'credit', 'delivered', { segmentIndex: 2, segmentCount: 3 }), false)
  assert.equal(f.ack(run.command, 'prefetch', 'delivered', { segmentIndex: 2, segmentCount: 3 }), false)
  assert.equal(f.bridge.voiceStats().deadline, deadline, 'preparation and producer credit are not playback progress')
  f.setContext('role-b:workspace-b')
  assert.equal(f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 2, segmentCount: 3 }), false)
  f.setContext('role-a:workspace-a')
  assert.equal(f.bridge.deliveryStatus(run.command.seq).segmentIndex, 1)
  assert.equal(f.bridge.deliveryStatus(run.command.seq).segmentCount, 3)
  f.advance(1000)
  assert.equal(f.bridge.speaking(), false)
  assert.equal(f.bridge.voiceStats().lastEvent.type, 'timeout')
  f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 2, segmentCount: 3 })
  assert.equal(f.bridge.speaking(), false, 'a timed-out batch cannot be resurrected')
  assert.equal(f.audit.status().counts['playback-started'], 1)
})

for (const phase of ['failed', 'interrupted']) {
  test('a new segment cannot revive playback after ' + phase, async () => {
    const f = fixture(), run = f.say()
    f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 0, segmentCount: 3 })
    await run.pending
    f.advance(1000)
    f.ack(run.command, phase, phase === 'failed' ? 'tts-failed' : 'interrupt')
    const final = f.bridge.voiceStats().lastEvent.type
    assert.equal(f.bridge.speaking(), false)
    f.ack(run.command, 'playback-started', 'delivered', { segmentIndex: 1, segmentCount: 3 })
    assert.equal(f.bridge.speaking(), false)
    assert.equal(f.bridge.voiceStats().deadline, 0)
    assert.equal(f.bridge.voiceStats().lastEvent.type, final)
    assert.equal(f.bridge.deliveryStatus(run.command.seq).segmentIndex, 0)
    assert.equal(f.audit.status().counts['playback-started'], 1)
  })
}

test('a newer command or a non-batch first receipt prevents late batch progress from extending the voice', async () => {
  const f = fixture(), old = f.say()
  f.ack(old.command, 'playback-started', 'delivered', { segmentIndex: 0, segmentCount: 3 })
  await old.pending
  const current = f.say()
  f.ack(current.command, 'speech-requested')
  const currentDeadline = f.bridge.voiceStats().deadline
  f.ack(old.command, 'playback-started', 'delivered', { segmentIndex: 1, segmentCount: 3 })
  assert.equal(f.bridge.voiceStats().deadline, currentDeadline)
  assert.equal(f.bridge.voiceStats().phase, 'preparing')
  f.ack(current.command, 'playback-started')
  await current.pending
  const playingDeadline = f.bridge.voiceStats().deadline
  f.advance(1000)
  f.ack(current.command, 'playback-started', 'delivered', { segmentIndex: 1, segmentCount: 3 })
  assert.equal(f.bridge.voiceStats().deadline, playingDeadline, 'a repeated phase cannot introduce a batch after the fact')
})

for (const terminal of ['failed', 'interrupted', 'timeout', 'newer-command']) {
  test('the first delayed onplaying after ' + terminal + ' cannot invent an audible delivery', async () => {
    const f = fixture(), old = f.say()
    f.ack(old.command, 'speech-requested')
    let current
    if (terminal === 'timeout') f.advance(240000)
    else if (terminal === 'newer-command') { current = f.say(); f.ack(current.command, 'speech-requested') }
    else f.ack(old.command, terminal, terminal === 'failed' ? 'tts-failed' : 'interrupt')
    assert.equal(f.ack(old.command, 'playback-started', 'delivered', { segmentIndex: 0, segmentCount: 3 }), false)
    assert.equal(f.bridge.deliveryStatus(old.command.seq).playbackStarted, false)
    assert.equal(f.audit.status().counts['playback-started'] || 0, 0)
    assert.equal(f.hooks.some(e => e.audible), false)
    if (current) {
      f.advance(240000)
      await current.pending
    }
    assert.equal((await old.pending).playbackStarted, false)
  })
}

test('voiceOutcome remains pending through transport, synthesis preparation and painted text until real onplaying', async () => {
  const f = fixture(), run = f.say()
  const status = () => f.bridge.voiceOutcome(run.command.seq).status
  assert.equal(status(), 'pending')
  f.ack(run.command, 'speech-requested')
  f.advance(20000)
  assert.equal(status(), 'pending', 'preparation is not audible playback')
  f.ack(run.command, 'displayed')
  await run.pending
  assert.equal(status(), 'pending', 'a painted caption is not audio onset')
  f.ack(run.command, 'playback-started')
  assert.equal(status(), 'playing')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(status(), 'ended')
})

test('voiceOutcome ends only after explicit ended for that sequence with actual playback', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'playback-started')
  await run.pending
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'playing')
  f.ack(run.command, 'playback-finished', 'ended')
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'playing', 'the exact voiceDone terminal is still required')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'ended')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'ended', 'duplicate valid completion is idempotent')
})

test('voiceOutcome refuses an ended claim when speech never actually started', async () => {
  const f = fixture(), run = f.say({ awaitDisplay: false })
  await run.pending
  f.ack(run.command, 'speech-requested')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'failed')
  assert.equal(f.ack(run.command, 'playback-started'), false, 'a later onset cannot repair a terminal with no real playback')
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'failed')
})

for (const reason of ['', 'error', 'cancelled']) {
  test('voiceOutcome does not accept completion reason ' + JSON.stringify(reason) + ' as ended', async () => {
    const f = fixture(), run = f.say()
    f.ack(run.command, 'playback-started')
    await run.pending
    f.bridge.voiceDone({ seq: run.command.seq, reason })
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'failed')
    f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'failed', 'a late normal done cannot overwrite an earlier failure')
  })
}

for (const phase of ['failed', 'interrupted']) {
  test('voiceOutcome preserves the ' + phase + ' terminal despite later ended and onplaying receipts', async () => {
    const f = fixture(), run = f.say()
    f.ack(run.command, 'playback-started')
    await run.pending
    f.ack(run.command, phase, phase === 'failed' ? 'tts-failed' : 'interrupt')
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, phase)
    f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, phase)
    assert.equal(f.ack(run.command, 'playback-started'), false)
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, phase)
  })
}

test('voiceOutcome interruption wins over an ended label on the same completion payload', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'playback-started')
  await run.pending
  f.bridge.voiceDone({ seq: run.command.seq, interrupted: true, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'interrupted')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'interrupted')
})

test('voiceOutcome preserves a real playback watchdog timeout after late ended', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'playback-started')
  await run.pending
  f.advance(90000)
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'timeout')
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'timeout')
  assert.equal(f.ack(run.command, 'playback-started'), false)
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'timeout')
})

for (const terminal of [false, true]) {
  test('voiceOutcome becomes stale after outputContext changes for ' + (terminal ? 'an ended' : 'a playing') + ' sequence', async () => {
    const f = fixture(), run = f.say()
    f.ack(run.command, 'playback-started')
    await run.pending
    if (terminal) f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, terminal ? 'ended' : 'playing')
    f.setContext('role-b:workspace-b:generation-2')
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'stale')
    f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'stale', 'late old-role completion cannot make the result current')
    f.setContext('role-a:workspace-a:generation-3')
    assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'stale', 'returning to a role does not reuse its old output generation')
  })
}

for (const started of [false, true]) {
  test('voiceOutcome for seq1 is not ended by seq2 completion when seq1 was ' + (started ? 'playing' : 'preparing'), async () => {
    const f = fixture(), old = f.say({ awaitDisplay: false })
    await old.pending
    f.ack(old.command, 'speech-requested')
    if (started) f.ack(old.command, 'playback-started')
    const current = f.say()
    f.ack(current.command, 'playback-started')
    await current.pending
    f.bridge.voiceDone({ seq: current.command.seq, reason: 'ended' })
    assert.equal(f.bridge.voiceOutcome(current.command.seq).status, 'ended')
    assert.ok(f.bridge.voiceStats().voiceDoneSeq >= old.command.seq, 'the legacy high-water completion counter advanced past seq1')
    assert.equal(await f.bridge.waitVoiceDone(old.command.seq, 1000), true, 'the legacy waiter alone cannot establish that seq1 played')
    assert.equal(f.bridge.voiceOutcome(old.command.seq).status, started ? 'playing' : 'pending')
    assert.notEqual(f.bridge.voiceOutcome(old.command.seq).status, 'ended', 'only seq1 own terminal can prove its completion')
  })
}

test('voiceOutcome never borrows a known completion for absent, invalid or future sequences', async () => {
  const f = fixture(), run = f.say()
  f.ack(run.command, 'playback-started')
  await run.pending
  f.bridge.voiceDone({ seq: run.command.seq, reason: 'ended' })
  for (const seq of [undefined, 0, -1, run.command.seq + 1, 'not-a-sequence']) {
    assert.equal(f.bridge.voiceOutcome(seq).status, 'stale')
  }
  assert.equal(f.bridge.voiceOutcome(run.command.seq).status, 'ended')
})
