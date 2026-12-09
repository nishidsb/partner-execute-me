'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const speechSession = require('../src/main/companion/speechSession')

const root = path.resolve(__dirname, '..')
const mainSource = fs.readFileSync(path.join(root, 'src/main/companion/speechOrchestrator.js'), 'utf8')
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer/overlay/pet.js'), 'utf8')

// Compile the production functions, keeping their actual private control flow.
// Only their host dependencies and completion timing are replaced by fixtures.
function productionFunction (source, name) {
  const match = new RegExp('^([ ]*)(?:async )?function ' + name + '\\s*\\(', 'm').exec(source)
  assert.ok(match, 'Missing production function ' + name)
  const closeToken = '\n' + (match[1] || '') + '}'
  const end = source.indexOf(closeToken, match.index)
  assert.notEqual(end, -1, 'Missing closing brace for ' + name)
  return source.slice(match.index, end + closeToken.length)
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function mainHarness (config = {}) {
  const requests = []
  const broadcasts = []
  const cancellations = []
  const current = { role: 'role-a' }
  const local = { cancelPending: reason => cancellations.push(reason) }
  const context = vm.createContext({
    AbortController,
    speechSession,
    current,
    curRoleId: () => current.role,
    cfg: () => ({ ttsMode: 'api', ttsProvider: 'gptsovits', replyLang: 'ja', ...config }),
    sysVoiceName: () => 'fixture-voice',
    subtitleFor: async () => '',
    spokenOnly: text => text,
    ttsLocal: local,
    ttsTiming: { cancel: () => {} },
    getNarrationPreparation: () => null,
    getPetBridge: () => ({}),
    require: name => {
      assert.equal(name, './ttsLocal')
      return local
    },
    bcast: (channel, payload) => broadcasts.push({ channel, payload }),
    log: () => {},
    synthesizeOne: (text, config, controller, isCurrent, roleId) => {
      const result = deferred()
      requests.push({ text, controller, isCurrent, roleId, result })
      return result.promise
    }
  })
  vm.runInContext(`
    let speakRunSeq = 0
    let speakAbortCtl = null
    let speakOwner = null
    let speakBatchSeq = 0
    let speakBatchRun = null
    let speechSessions = null
    let curWsDir = '/workspace/a'
    const getCurWsDir = () => curWsDir
    const imSpeechRuns = new Map()
    const speechOwnerSources = new WeakSet()
    ${productionFunction(mainSource, 'captureSpeechOwner')}
    ${productionFunction(mainSource, 'cancelSpeech')}
    ${productionFunction(mainSource, 'speechScopeCurrent')}
    ${productionFunction(mainSource, 'speakBatchProgress')}
    ${productionFunction(mainSource, 'registerSpeechSessionIpc')}
    ${productionFunction(mainSource, 'speakBatchStart')}
    globalThis.host = {
      cancelSpeech, speechScopeCurrent, speakBatchStart, progress: speakBatchProgress, registerSpeechSessionIpc, captureOwner: captureSpeechOwner,
      workspace: value => { curWsDir = value },
      state: () => ({ generation: speakRunSeq, owner: speakOwner, controller: speakAbortCtl, batchRun: speakBatchRun })
    }
    speechSessions = speechSession.createController({
      currentScope: () => ({ roleId: curRoleId(), workspace: curWsDir, configFingerprint: 'fixture-config' }),
      makeSessionId: (() => { let id = 0; return () => 'session-' + (++id) })(),
      startBatch: (segments, owner, sessionId) => host.speakBatchStart(segments, owner, sessionId),
      startDynamicBatch: (owner, sessionId) => host.speakBatchStart([], owner, sessionId, { dynamic: true }),
      appendDynamicBatch: (batch, index, segment) => {
        const run = speakBatchRun
        return !!(run && run.id === batch?.id && run.sessionId === batch?.sessionId && run.append(index, segment))
      },
      sealDynamicBatch: (batch, finalCount) => {
        const run = speakBatchRun
        return run && run.id === batch?.id && run.sessionId === batch?.sessionId ? run.seal(finalCount) : null
      },
      cancelDynamicBatch: (batch, reason) => {
        const run = speakBatchRun
        if (run && run.id === batch?.id && run.sessionId === batch?.sessionId) run.cancel(reason)
      }
    })
    host.sessions = speechSessions
  `, context, { filename: 'production-tts-host-lifecycle.js' })
  return { host: context.host, current, config, requests, broadcasts, cancellations }
}

function rendererHarness ({ holdPlayback = false, holdBeforeStart = false, dynamicMode = false } = {}) {
  const listeners = new Set()
  const timers = new Set()
  const invocations = []
  const plays = []
  const started = []
  const actions = []
  const captions = []
  const credits = []
  const deliveries = []
  const cancelledRequests = []
  const assistantPlanCancellations = []
  const pendingPlayback = []
  let stopCalls = 0
  const handshake = deferred()
  const aura = {
      onSpeakSeg: callback => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
      speakBatch: (segments, requestId) => {
        invocations.push({ segments, requestId })
        return handshake.promise
      },
      cancelSpeech: requestId => cancelledRequests.push(requestId),
      speakBatchProgress: (id, i, requestId) => credits.push({ id, i, requestId })
    }
  if (dynamicMode) {
    const dynamic = { sessionId: 'dynamic-session', batchId: 77, prefixSha256: 'prefix-0', segments: [] }
    aura.openSpeechSession = async (requestId, options) => {
      assert.equal(options?.dynamic, true)
      return { ok: true, version: 1, dynamic: true, sessionId: dynamic.sessionId, batchId: dynamic.batchId, prefixSha256: dynamic.prefixSha256 }
    }
    aura.appendSpeechSession = async (sessionId, index, segment, previousPrefixSha256) => {
      if (sessionId !== dynamic.sessionId || index !== dynamic.segments.length || previousPrefixSha256 !== dynamic.prefixSha256) return { ok: false, stale: true }
      dynamic.segments.push(segment)
      dynamic.prefixSha256 = 'prefix-' + dynamic.segments.length
      return { ok: true, version: 1, sessionId, index, prefixSha256: dynamic.prefixSha256 }
    }
    aura.sealSpeechSession = async (sessionId, finalCount) => {
      if (sessionId !== dynamic.sessionId || finalCount !== dynamic.segments.length) return { ok: false, stale: true }
      return { ok: true, version: 1, sessionId, count: finalCount, id: dynamic.batchId, dynamic: true }
    }
    aura.dynamicState = () => ({ ...dynamic, segments: dynamic.segments.slice() })
  }
  const context = vm.createContext({
    window: { aura },
    setTimeout: (callback, delay) => { const timer = { callback, delay }; timers.add(timer); return timer },
    clearTimeout: timer => timers.delete(timer),
    playActions: value => actions.push(Array.from(value)),
    reportPetDelivery: (...args) => deliveries.push(args),
    onCaption: (text, i) => captions.push({ text, i }),
    onAssistantPlanCancel: () => assistantPlanCancellations.push('revoked'),
    playVoice: (url, speed, vol, env, delivery) => {
      plays.push(url)
      const playback = deferred()
      const entry = { ...playback, delivery, url }
      pendingPlayback.push(entry)
      if (!holdBeforeStart) { started.push(url); delivery.onStart?.() }
      if (!holdPlayback) playback.resolve()
      return playback.promise
    },
    stopVoice: () => {
      stopCalls++
      for (const playback of pendingPlayback) playback.resolve()
    }
  })
  vm.runInContext(`
    let readSeq = 7
    let speechRequestId = 'request-current'
    let speechBatchCaptions = false
    let assistantSpeechCancel = onAssistantPlanCancel
    const speechCancelWaiters = new Set()
    ${productionFunction(rendererSource, 'speakScriptBatch')}
    ${productionFunction(rendererSource, 'cancelSpeechPlayback')}
    globalThis.client = {
      start: (script, options) => speakScriptBatch(script, 1, readSeq, 22, speechRequestId, onCaption, options),
      cancel: cancelSpeechPlayback,
      state: () => ({ generation: readSeq, requestId: speechRequestId, waiters: speechCancelWaiters.size })
    }
  `, context, { filename: 'production-tts-renderer-lifecycle.js' })
  return {
    client: context.client, plays, started, actions, captions, credits, deliveries, invocations, timers, listeners, cancelledRequests, assistantPlanCancellations, handshake,
    dynamicState: () => aura.dynamicState?.(),
    startPlayback: index => { const entry = pendingPlayback[index]; assert.ok(entry); started.push(entry.url); entry.delivery.onStart?.() },
    endPlayback: index => { const entry = pendingPlayback[index]; assert.ok(entry); entry.resolve() },
    playbackDelivery: index => pendingPlayback[index]?.delivery,
    stopCalls: () => stopCalls,
    emit: payload => { for (const listener of [...listeners]) listener(payload) }
  }
}

test('renderer cancellation notifies the installed assistant plan hook while preserved plan startup keeps it current', () => {
  const h = rendererHarness()
  h.client.cancel(false)
  assert.deepEqual(h.assistantPlanCancellations, ['revoked'])
  h.client.cancel(true, true)
  assert.deepEqual(h.assistantPlanCancellations, ['revoked'], 'starting an accepted plan must not revoke its own capability')
  h.client.cancel()
  assert.deepEqual(h.assistantPlanCancellations, ['revoked', 'revoked'])
})

test('a stale owner cancellation cannot abort a newer owner speech run', async () => {
  const h = mainHarness()
  await h.host.speakBatchStart(['first'], { senderId: 1, requestId: 'old' })
  await h.host.speakBatchStart(['second'], { senderId: 2, requestId: 'new' })
  assert.equal(h.requests[0].controller.signal.aborted, true, 'starting a new run aborts the old one')
  const before = h.host.state()
  assert.equal(h.host.cancelSpeech('late-old-window', { senderId: 1, requestId: 'old' }), false)
  assert.equal(h.host.cancelSpeech('wrong-token', { senderId: 2, requestId: 'old' }), false)
  assert.equal(h.host.state().generation, before.generation)
  assert.equal(h.requests[1].controller.signal.aborted, false)
  assert.equal(h.host.cancelSpeech('current-owner', { senderId: 2, requestId: 'new' }), true)
  assert.equal(h.requests[1].controller.signal.aborted, true)
  for (const request of h.requests) request.result.resolve({ ok: true, url: 'fixture.wav' })
  await flush()
  assert.equal(h.broadcasts.length, 0, 'cancelled results are never broadcast')
})

test('confirmed speech session seals once into the production serialized batch and keeps session receipts bound', async () => {
  const h = mainHarness()
  const owner = { senderId: 31, requestId: 'confirmed-reply' }
  const opened = h.host.sessions.open(owner)
  assert.equal(opened.ok, true)
  const first = { say: 'first', acts: ['wave'] }
  const second = { say: 'second', acts: [] }
  const a0 = h.host.sessions.append(owner, opened.sessionId, 0, first, opened.prefixSha256)
  const a1 = h.host.sessions.append(owner, opened.sessionId, 1, second, a0.prefixSha256)
  const batch = await h.host.sessions.seal(owner, opened.sessionId, 2, a1.prefixSha256)
  assert.equal(batch.ok, true)
  assert.equal(batch.sessionId, opened.sessionId)
  assert.deepEqual(h.requests.map(request => request.text), ['first'])
  assert.equal(h.host.state().batchRun.sessionId, opened.sessionId)
  assert.equal(h.host.progress({ id: batch.id, i: 0, sessionId: 'wrong-session' }, owner), false)
  assert.equal(h.host.progress({ id: batch.id, i: 0, sessionId: opened.sessionId }, owner), true)
  h.requests[0].result.resolve({ ok: true, url: 'session-first.wav' })
  await flush()
  assert.equal(h.broadcasts.length, 1)
  assert.equal(h.broadcasts[0].payload.sessionId, opened.sessionId)
  const requestCount = h.requests.length
  const duplicate = await h.host.sessions.seal(owner, opened.sessionId, 2, a1.prefixSha256)
  assert.deepEqual(duplicate, batch)
  assert.equal(h.requests.length, requestCount, 'duplicate seal does not open a second endpoint batch')
})

test('interrupting an open production speech session cancels its unsealed prefix before synthesis', async () => {
  const h = mainHarness()
  const owner = { senderId: 38, requestId: 'interrupt-open-session' }
  const opened = h.host.sessions.open(owner)
  const appended = h.host.sessions.append(owner, opened.sessionId, 0, { say: 'must remain unsaid', acts: [] }, opened.prefixSha256)
  assert.equal(appended.ok, true)
  assert.equal(h.host.cancelSpeech('renderer-interrupt', owner), true)
  assert.equal(h.host.sessions.inspect(opened.sessionId).status, 'cancelled')
  assert.equal((await h.host.sessions.seal(owner, opened.sessionId, 1, appended.prefixSha256)).stale, true)
  assert.equal(h.requests.length, 0)
  assert.equal(h.broadcasts.length, 0)
})

test('cancelling an unrelated unsealed session never aborts another renderer active speech run', async () => {
  const h = mainHarness()
  const activeOwner = { senderId: 40, requestId: 'active-batch' }
  await h.host.speakBatchStart(['keep playing'], activeOwner)
  const activeController = h.host.state().controller
  const stagingOwner = { senderId: 41, requestId: 'staging-only' }
  const opened = h.host.sessions.open(stagingOwner)
  const appended = h.host.sessions.append(stagingOwner, opened.sessionId, 0, { say: 'not yet audible', acts: [] }, opened.prefixSha256)
  assert.equal(appended.ok, true)

  assert.equal(h.host.cancelSpeech('cancel-staging-only', stagingOwner), true)
  assert.equal(activeController.signal.aborted, false)
  assert.equal(h.host.state().owner.requestId, activeOwner.requestId)
  assert.equal((await h.host.sessions.seal(stagingOwner, opened.sessionId, 1, appended.prefixSha256)).stale, true)
  assert.equal(h.requests.length, 1)
})

for (const change of ['role', 'workspace']) {
  test('a late synthesis result is dropped after ' + change + ' changes', async () => {
    const h = mainHarness()
    await h.host.speakBatchStart(['first', 'second', 'third'], { senderId: 1, requestId: 'scope' })
    assert.ok(h.requests.length > 0)
    assert.ok(h.requests.every(request => request.roleId === 'role-a'), 'batch synthesis captures role identity')
    if (change === 'role') h.current.role = 'role-b'
    else h.host.workspace('/workspace/b')
    for (const request of h.requests) {
      assert.equal(request.isCurrent(), false)
      request.result.resolve({ ok: true, url: 'late-' + request.text + '.wav' })
    }
    const initialRequestCount = h.requests.length
    await flush()
    assert.equal(h.broadcasts.length, 0)
    assert.equal(h.requests.length, initialRequestCount, 'no further batch work starts after scope invalidation')
  })
}

for (const entry of [
  { name: 'explicit local GPT-SoVITS', config: { ttsProvider: 'gptsovits' }, concurrency: 1 },
  { name: 'local preference over Fish', config: { ttsProvider: 'fish', ttsLocalPreferred: true }, concurrency: 1 },
  { name: 'cloud Fish', config: { ttsProvider: 'fish', ttsLocalPreferred: false }, concurrency: 2 },
  { name: 'cloud OpenAI-compatible', config: { ttsProvider: 'openai' }, concurrency: 2 }
]) {
  test(entry.name + ' starts bounded synthesis workers and pulls the next segment only after completion', async () => {
    const h = mainHarness(entry.config)
    const segments = ['first', 'second', 'third']
    const batch = await h.host.speakBatchStart(segments, { senderId: 1, requestId: 'workers' })
    assert.equal(batch.ok, true)
    assert.equal(h.requests.length, entry.concurrency, 'only the selected number of initial workers starts')
    assert.deepEqual(h.requests.map(request => request.text), segments.slice(0, entry.concurrency))

    let completed = 0
    let maximumActive = h.requests.length
    for (let i = 0; i < segments.length; i++) {
      assert.ok(h.requests[i], 'the next fixture request is available after its predecessor completed')
      h.requests[i].result.resolve({ ok: true, url: segments[i] + '.wav' })
      completed++
      await flush()
      const active = h.requests.length - completed
      maximumActive = Math.max(maximumActive, active)
      assert.ok(active <= entry.concurrency, 'active synthesis remains within its selected limit')
      assert.equal(h.requests.length, Math.min(segments.length, entry.concurrency + completed), 'each completion pulls one next segment')
    }

    assert.equal(maximumActive, entry.concurrency)
    assert.deepEqual(h.requests.map(request => request.text), segments, 'every segment eventually starts in script order')
    assert.deepEqual(h.broadcasts.map(event => event.payload.i), [0, 1, 2], 'each completed synthesis emits its own segment receipt')
  })
}

async function resolveAvailableSynthesis (h, cursor) {
  while (cursor < h.requests.length) {
    const request = h.requests[cursor++]
    request.result.resolve({ ok: true, url: request.text + '.wav' })
    await flush()
  }
  return cursor
}

for (const config of [
  { ttsProvider: 'gptsovits' },
  { ttsProvider: 'fish', ttsLocalPreferred: false }
]) {
  test(config.ttsProvider + ' rolls a reply longer than twelve segments within the current-plus-two preparation window', async () => {
    const h = mainHarness(config)
    const owner = { senderId: 4, requestId: 'long-reply' }
    const segments = Array.from({ length: 19 }, (_, i) => 'segment-' + i)
    const batch = await h.host.speakBatchStart(segments, owner)
    assert.equal(batch.count, segments.length, 'no silent twelve-segment truncation')
    let completed = await resolveAvailableSynthesis(h, 0)
    assert.equal(h.requests.length, 3, 'preparation parks after its initial bounded window')
    assert.ok(h.broadcasts.every(event => event.channel === 'companion:speakSeg'), 'preparation emits no playback/delivery event')

    for (let i = 0; i < segments.length; i++) {
      if (!h.host.state().batchRun) break // All synthesis is complete; remaining audio can play without more credit.
      assert.equal(h.host.progress({ id: batch.id, i }, owner), true)
      completed = await resolveAvailableSynthesis(h, completed)
      const expectedPrepared = Math.min(segments.length, Math.max(3, i + 3))
      assert.equal(h.requests.length, expectedPrepared, 'the playing segment ' + i + ' has at most two successors prepared or in flight')
    }
    assert.equal(completed, segments.length)
    assert.deepEqual(h.requests.map(request => request.text), segments)
    assert.deepEqual(h.broadcasts.map(event => event.payload.i), segments.map((_, i) => i), 'every segment receives its own audio result')
    assert.equal(h.host.state().batchRun, null, 'finished workers release batch state')
  })
}

test('wrong owners, stale batch IDs, and out-of-order progress cannot unlock parked workers', async () => {
  const h = mainHarness()
  const owner = { senderId: 4, requestId: 'owner' }
  const batch = await h.host.speakBatchStart(['zero', 'one', 'two', 'three', 'four'], owner)
  await resolveAvailableSynthesis(h, 0)
  assert.equal(h.requests.length, 3)
  for (const [payload, candidate] of [
    [{ id: batch.id, i: 0 }, { senderId: 5, requestId: 'owner' }],
    [{ id: batch.id, i: 0 }, { senderId: 4, requestId: 'other' }],
    [{ id: batch.id + 1, i: 0 }, owner],
    [{ id: batch.id, i: 1 }, owner],
    [{ id: batch.id, i: -1 }, owner],
    [{ id: batch.id, i: 0.5 }, owner]
  ]) assert.equal(h.host.progress(payload, candidate), false)
  await flush()
  assert.equal(h.requests.length, 3)
  h.host.cancelSpeech('cancel-parked', owner)
  await flush()
  assert.equal(h.host.state().batchRun, null, 'aborting wakes parked workers and releases run ownership')
  assert.equal(h.requests.length, 3, 'cancelled parked workers submit no new synthesis')
  assert.equal(h.host.progress({ id: batch.id, i: 0 }, owner), false)
})

function fakeWebContents (id) {
  const sender = new EventEmitter()
  sender.id = id
  return sender
}

test('registered production IPC open/append/seal uses the authenticated owner and existing playback credit lane', async () => {
  const h = mainHarness()
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => listeners.set(channel, fn) }
  h.host.registerSpeechSessionIpc(ipcMain)
  const sender = fakeWebContents(51)
  const event = { sender }
  const requestId = 'ipc-session-request'
  const open = await handlers.get('companion:speech-session-open')(event, requestId)
  assert.equal(open.ok, true)
  let prefix = open.prefixSha256
  for (let i = 0; i < 4; i++) {
    const appended = await handlers.get('companion:speech-session-append')(event, {
      sessionId: open.sessionId, index: i, segment: { say: 'sentence-' + i, acts: [] }, previousPrefixSha256: prefix, requestId
    })
    assert.equal(appended.ok, true)
    prefix = appended.prefixSha256
  }
  const batch = await handlers.get('companion:speech-session-seal')(event, {
    sessionId: open.sessionId, finalCount: 4, finalPrefixSha256: prefix, requestId
  })
  assert.equal(batch.ok, true)
  assert.equal(batch.sessionId, open.sessionId)
  assert.deepEqual(h.requests.map(request => request.text), ['sentence-0'])
  h.requests[0].result.resolve({ ok: true, url: 'sentence-0.wav' })
  await flush()
  assert.equal(h.requests.length, 2)
  h.requests[1].result.resolve({ ok: true, url: 'sentence-1.wav' })
  await flush()
  assert.equal(h.requests.length, 3)
  h.requests[2].result.resolve({ ok: true, url: 'sentence-2.wav' })
  await flush()
  assert.equal(h.host.state().batchRun.sessionId, open.sessionId)
  assert.equal(h.host.progress({ id: batch.id, i: 0, requestId, sessionId: open.sessionId }, { senderId: sender.id, requestId }), true)
  const progress = listeners.get('companion:speakBatchProgress')
  assert.equal(progress(event, { id: batch.id, i: 0, requestId, sessionId: 'wrong-session' }), false)
  await flush()
  assert.equal(h.requests.length, 3, 'wrong session receipt cannot release synthesis backpressure')
  assert.equal(progress(event, { id: batch.id, i: 1, requestId, sessionId: open.sessionId }), true)
  for (let i = 0; i < 4 && h.requests.length < 4; i++) await flush()
  assert.equal(h.requests.length, 4, 'the authenticated real segment receipt releases one next request')
  assert.equal(h.requests[3].text, 'sentence-3')
})

test('dynamic production IPC keeps one run waiting at an empty tail and resumes on authenticated append', async () => {
  const h = mainHarness()
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => listeners.set(channel, fn) }
  h.host.registerSpeechSessionIpc(ipcMain)
  const sender = fakeWebContents(52)
  const event = { sender }
  const requestId = 'dynamic-ipc-session'
  const open = await handlers.get('companion:speech-session-open')(event, requestId, { dynamic: true })

  assert.equal(open.ok, true)
  assert.equal(open.dynamic, true)
  assert.ok(Number.isInteger(open.batchId), 'open establishes the same host-owned playback run')
  assert.equal(h.requests.length, 0)
  const runGeneration = h.host.state().generation
  const first = await handlers.get('companion:speech-session-append')(event, {
    sessionId: open.sessionId, index: 0, segment: { say: '第一句。', acts: [] }, previousPrefixSha256: open.prefixSha256, requestId
  })
  assert.equal(first.ok, true)
  const duplicate = await handlers.get('companion:speech-session-append')(event, {
    sessionId: open.sessionId, index: 0, segment: { say: '第一句。', acts: [] }, previousPrefixSha256: open.prefixSha256, requestId
  })
  assert.equal(duplicate.duplicate, true)
  const gap = await handlers.get('companion:speech-session-append')(event, {
    sessionId: open.sessionId, index: 2, segment: { say: 'gap', acts: [] }, previousPrefixSha256: first.prefixSha256, requestId
  })
  assert.equal(gap.ok, false, 'an out-of-order append cannot change the accepted frontier')
  assert.deepEqual(h.requests.map(request => request.text), ['第一句。'])
  h.requests[0].result.resolve({ ok: true, url: 'first.wav' })
  await flush()
  assert.equal(h.requests.length, 1, 'worker waits at the temporary empty tail instead of exiting')
  assert.equal(h.host.state().generation, runGeneration, 'append does not replace the speech run')
  assert.equal(h.host.state().batchRun.id, open.batchId)

  const second = await handlers.get('companion:speech-session-append')(event, {
    sessionId: open.sessionId, index: 1, segment: { say: '第二句。', acts: [] }, previousPrefixSha256: first.prefixSha256, requestId
  })
  assert.equal(second.ok, true)
  assert.deepEqual(h.requests.map(request => request.text), ['第一句。', '第二句。'])
  h.requests[1].result.resolve({ ok: true, url: 'second.wav' })
  await flush()
  const sealed = await handlers.get('companion:speech-session-seal')(event, {
    sessionId: open.sessionId, finalCount: 2, finalPrefixSha256: second.prefixSha256, requestId
  })
  assert.equal(sealed.ok, true)
  assert.equal(sealed.id, open.batchId)
  assert.equal(sealed.count, 2)
  assert.equal(sealed.sessionId, open.sessionId)
  assert.deepEqual(await handlers.get('companion:speech-session-seal')(event, {
    sessionId: open.sessionId, finalCount: 2, finalPrefixSha256: second.prefixSha256, requestId
  }), sealed, 'duplicate seal returns the same batch identity')
  const late = await handlers.get('companion:speech-session-append')(event, {
    sessionId: open.sessionId, index: 2, segment: { say: 'late', acts: [] }, previousPrefixSha256: second.prefixSha256, requestId
  })
  assert.equal(late.ok, false, 'a sealed dynamic run refuses further append')
  assert.equal(h.requests.length, 2, 'sealing does not requeue or duplicate submitted segments')
  assert.equal(h.host.progress({ id: open.batchId, i: 0, requestId, sessionId: open.sessionId }, { senderId: sender.id, requestId }), true)
  assert.equal(h.host.progress({ id: open.batchId, i: 1, requestId, sessionId: open.sessionId }, { senderId: sender.id, requestId }), true)
  await flush()
  assert.equal(h.host.state().batchRun, null, 'sealed run retires only after final playback credit')
})

test('dynamic session cancellation wakes parked workers and revokes later appends', async () => {
  const h = mainHarness()
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => listeners.set(channel, fn) }
  h.host.registerSpeechSessionIpc(ipcMain)
  const sender = fakeWebContents(53)
  const event = { sender }
  const requestId = 'dynamic-cancel-session'
  const opened = await handlers.get('companion:speech-session-open')(event, requestId, { dynamic: true })
  assert.equal(opened.ok, true)
  const controller = h.host.state().controller
  assert.equal(h.host.cancelSpeech('user-interrupt', { senderId: sender.id, requestId }), true)
  await flush()
  assert.equal(controller.signal.aborted, true)
  assert.equal(h.host.state().batchRun, null)
  assert.equal(h.host.sessions.inspect(opened.sessionId).status, 'cancelled')
  const appended = await handlers.get('companion:speech-session-append')(event, {
    sessionId: opened.sessionId, index: 0, segment: { say: 'must remain silent', acts: [] }, previousPrefixSha256: opened.prefixSha256, requestId
  })
  assert.equal(appended.stale, true)
  assert.equal(h.requests.length, 0)
})

test('dynamic session scope change aborts its parked host worker before append', async () => {
  const h = mainHarness()
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => listeners.set(channel, fn) }
  h.host.registerSpeechSessionIpc(ipcMain)
  const sender = fakeWebContents(54)
  const event = { sender }
  const requestId = 'dynamic-scope-session'
  const opened = await handlers.get('companion:speech-session-open')(event, requestId, { dynamic: true })
  assert.equal(opened.ok, true)
  const controller = h.host.state().controller
  h.current.role = 'role-b'
  const appended = await handlers.get('companion:speech-session-append')(event, {
    sessionId: opened.sessionId, index: 0, segment: { say: 'stale scope', acts: [] }, previousPrefixSha256: opened.prefixSha256, requestId
  })
  await flush()
  assert.equal(appended.stale, true)
  assert.equal(controller.signal.aborted, true)
  assert.equal(h.host.state().batchRun, null)
  assert.equal(h.requests.length, 0)
})

test('dynamic synthesis result is discarded and cancelled when the voice config changes', async () => {
  const h = mainHarness()
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => listeners.set(channel, fn) }
  h.host.registerSpeechSessionIpc(ipcMain)
  const sender = fakeWebContents(55)
  const event = { sender }
  const requestId = 'dynamic-config-session'
  const opened = await handlers.get('companion:speech-session-open')(event, requestId, { dynamic: true })
  const controller = h.host.state().controller
  const appended = await handlers.get('companion:speech-session-append')(event, {
    sessionId: opened.sessionId, index: 0, segment: { say: 'old voice config', acts: [] }, previousPrefixSha256: opened.prefixSha256, requestId
  })
  assert.equal(appended.ok, true)
  assert.deepEqual(h.requests.map(request => request.text), ['old voice config'])
  h.config.ttsProvider = 'fish'
  h.requests[0].result.resolve({ ok: true, url: 'stale-config.wav' })
  await flush()
  assert.equal(controller.signal.aborted, true)
  assert.equal(h.broadcasts.filter(item => item.channel === 'companion:speakSeg').length, 0)
  assert.equal(h.host.state().batchRun, null)
  const next = await handlers.get('companion:speech-session-append')(event, {
    sessionId: opened.sessionId, index: 1, segment: { say: 'must not append', acts: [] }, previousPrefixSha256: appended.prefixSha256, requestId
  })
  assert.equal(next.stale, true)
})

for (const lifecycleEvent of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
  test('owner ' + lifecycleEvent + ' cancels preparation and releases parked synthesis workers', async () => {
    const h = mainHarness()
    const sender = fakeWebContents(17)
    const owner = h.host.captureOwner({ sender }, 'parked-owner')
    await h.host.speakBatchStart(['zero', 'one', 'two', 'three', 'four'], owner)
    await resolveAvailableSynthesis(h, 0)
    assert.equal(h.requests.length, 3)
    assert.ok(h.host.state().batchRun)
    const controller = h.host.state().controller
    if (lifecycleEvent === 'did-start-navigation') sender.emit(lifecycleEvent, {}, 'file:///overlay/index.html', false, true)
    else sender.emit(lifecycleEvent, {}, { reason: 'crashed' })
    await flush()
    assert.equal(controller.signal.aborted, true)
    assert.equal(h.host.state().batchRun, null)
    assert.equal(h.host.state().owner, null)
    assert.equal(h.requests.length, 3, 'no synthesis starts after the owner disappears')
  })
}

test('renderer lifecycle ending before seal revokes an open session before any synthesis starts', async () => {
  const h = mainHarness()
  const sender = fakeWebContents(22)
  const owner = h.host.captureOwner({ sender }, 'open-session-owner')
  const opened = h.host.sessions.open(owner)
  const appended = h.host.sessions.append(owner, opened.sessionId, 0, { say: 'not audible after unload', acts: [] }, opened.prefixSha256)
  assert.equal(appended.ok, true)
  sender.emit('destroyed')
  assert.equal(h.host.sessions.inspect(opened.sessionId).status, 'cancelled')
  assert.equal((await h.host.sessions.seal(owner, opened.sessionId, 1, appended.prefixSha256)).stale, true)
  assert.equal(h.requests.length, 0)
  assert.equal(h.broadcasts.length, 0)
})

test('owner lifecycle listeners are installed once and distinguish in-page navigation from a reload', async () => {
  const h = mainHarness()
  const sender = fakeWebContents(17)
  for (let i = 0; i < 24; i++) h.host.captureOwner({ sender }, 'unused-' + i)
  for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) assert.equal(sender.listenerCount(name), 1, name + ' listener must not accumulate per request')
  const owner = h.host.captureOwner({ sender }, 'first-real-request')
  await h.host.speakBatchStart(['one'], owner)
  const controller = h.requests[0].controller
  sender.emit('did-start-navigation', {}, 'file:///overlay/index.html#panel', true, true)
  sender.emit('did-start-navigation', {}, 'https://frame.example/', false, false)
  assert.equal(controller.signal.aborted, false, 'in-place and subframe changes keep current audio')
  sender.emit('did-start-navigation', {}, 'file:///overlay/index.html', false, true)
  assert.equal(controller.signal.aborted, true)
  h.requests[0].result.resolve({ ok: true, url: 'late.wav' })
  await flush()
  assert.equal(h.broadcasts.length, 0)
})

test('a lifecycle event cancels the current request on the same sender rather than its first captured token', async () => {
  const h = mainHarness()
  const sender = fakeWebContents(17)
  const oldOwner = h.host.captureOwner({ sender }, 'old-token')
  await h.host.speakBatchStart(['old'], oldOwner)
  const newOwner = h.host.captureOwner({ sender }, 'new-token')
  await h.host.speakBatchStart(['new'], newOwner)
  const currentController = h.requests[1].controller
  assert.equal(currentController.signal.aborted, false)
  sender.emit('render-process-gone', {}, { reason: 'crashed' })
  assert.equal(currentController.signal.aborted, true, 'reload/crash applies to the current request')
  for (const request of h.requests) request.result.resolve({ ok: true, url: 'late.wav' })
  await flush()
})

test('late lifecycle events from an old WebContents cannot cancel a different current sender, even with a reused numeric ID', async () => {
  const h = mainHarness()
  const oldSender = fakeWebContents(17)
  const newSender = fakeWebContents(17)
  await h.host.speakBatchStart(['old'], h.host.captureOwner({ sender: oldSender }, 'shared-token'))
  await h.host.speakBatchStart(['new'], h.host.captureOwner({ sender: newSender }, 'shared-token'))
  const newController = h.requests[1].controller
  oldSender.emit('destroyed')
  oldSender.emit('render-process-gone', {}, { reason: 'crashed' })
  oldSender.emit('did-start-navigation', {}, 'file:///overlay/index.html', false, true)
  assert.equal(newController.signal.aborted, false)
  assert.equal(h.host.state().owner.senderRef, newSender)
  newSender.emit('destroyed')
  assert.equal(newController.signal.aborted, true)
  for (const request of h.requests) request.result.resolve({ ok: true, url: 'late.wav' })
  await flush()
})

test('renderer retains early segment events until the matching batch handshake arrives', async () => {
  const h = rendererHarness()
  const pending = h.client.start([{ say: 'one', acts: [] }, { say: 'two', acts: [] }])
  h.emit({ id: 999, i: 0, url: 'stale.wav' })
  h.emit({ id: 42, i: 1, url: 'second.wav' })
  h.emit({ id: 42, i: 0, url: 'first.wav' })
  assert.equal(h.plays.length, 0, 'no event plays before its batch is known')
  h.handshake.resolve({ ok: true, id: 42, count: 2 })
  assert.equal(await pending, true)
  assert.deepEqual(h.plays, ['first.wav', 'second.wav'], 'matching events play in script order')
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(h.client.state().waiters, 0)
})

test('a failed sentence cancels its prepared tail instead of skipping words or replaying the full prefix', async () => {
  const h = rendererHarness()
  const pending = h.client.start([{ say: 'first', acts: [] }, { say: 'must not speak', acts: [] }])
  h.handshake.resolve({ ok: true, id: 42, count: 2 })
  await flush()
  h.emit({ id: 42, i: 1, url: 'tail.wav' })
  h.emit({ id: 42, i: 0, err: 'synth-failed' })
  assert.equal(await pending, true, 'accepted batches never trigger whole-text replay')
  assert.deepEqual(h.plays, [])
  assert.deepEqual(h.cancelledRequests, ['request-current'])
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
})

test('captions, actions, and preparation credit wait for actual playback start and remain bound to the playing segment', async () => {
  const h = rendererHarness({ holdPlayback: true, holdBeforeStart: true })
  const pending = h.client.start([{ say: 'first source', acts: ['wave'] }, { say: 'second source', acts: ['nod'] }])
  h.emit({ id: 42, i: 0, caption: 'first translation' })
  h.emit({ id: 42, i: 1, caption: 'second early translation' })
  h.emit({ id: 42, i: 0, url: 'first.wav' })
  h.handshake.resolve({ ok: true, id: 42, count: 2 })
  await flush()
  assert.deepEqual(h.plays, ['first.wav'], 'audio may be prepared before the media device begins playing')
  assert.deepEqual(h.started, [])
  assert.deepEqual(h.captions, [], 'prefetched captions are not visible')
  assert.deepEqual(h.actions, [], 'prefetched actions do not perform')
  assert.deepEqual(h.credits, [], 'preparing audio does not report that it opened')

  h.startPlayback(0)
  assert.deepEqual(h.captions, [{ text: 'first translation', i: 0 }])
  assert.deepEqual(h.actions, [['wave']])
  assert.deepEqual(h.credits, [{ id: 42, i: 0, requestId: 'request-current' }])
  h.emit({ id: 42, i: 0, caption: 'first corrected translation' })
  h.emit({ id: 42, i: 1, caption: 'second latest translation' })
  h.emit({ id: 999, i: 0, caption: 'wrong-batch translation' })
  assert.deepEqual(h.captions.at(-1), { text: 'first corrected translation', i: 0 })

  h.emit({ id: 42, i: 1, url: 'second.wav' })
  h.endPlayback(0)
  await flush()
  assert.deepEqual(h.plays, ['first.wav', 'second.wav'])
  const captionCount = h.captions.length
  h.emit({ id: 42, i: 0, caption: 'obsolete translation' })
  assert.equal(h.captions.length, captionCount, 'a finished segment cannot overwrite the next one')
  h.startPlayback(1)
  assert.deepEqual(h.captions.at(-1), { text: 'second latest translation', i: 1 })
  assert.deepEqual(h.actions, [['wave'], ['nod']])
  h.endPlayback(1)
  assert.equal(await pending, true)
  assert.equal(h.timers.size, 0)
})

test('late media onStart after cancellation cannot show captions, perform actions, or release queue credit', async () => {
  const h = rendererHarness({ holdPlayback: true, holdBeforeStart: true })
  const pending = h.client.start([{ say: 'old source', acts: ['wave'] }, { say: 'never spoken', acts: ['nod'] }])
  h.handshake.resolve({ ok: true, id: 42, count: 2 })
  await flush()
  h.emit({ id: 42, i: 0, caption: 'old translation', url: 'old.wav' })
  h.emit({ id: 42, i: 1, url: 'queued.wav' })
  assert.deepEqual(h.plays, ['old.wav'])
  h.client.cancel()
  assert.equal(await pending, false)
  h.startPlayback(0)
  await flush()
  assert.deepEqual(h.captions, [])
  assert.deepEqual(h.actions, [])
  assert.deepEqual(h.credits, [])
  assert.deepEqual(h.plays, ['old.wav'], 'a queued segment never reaches the audio device')
  assert.equal(h.timers.size, 0, 'late playback callbacks do not resurrect a watchdog')
})

test('renderer plays every segment beyond twelve and renews a single watchdog for each segment', async () => {
  const h = rendererHarness({ holdPlayback: true, holdBeforeStart: true })
  const script = Array.from({ length: 17 }, (_, i) => ({ say: 'source-' + i, acts: [] }))
  const pending = h.client.start(script)
  h.handshake.resolve({ ok: true, id: 42, count: script.length })
  await flush()
  for (let i = 0; i < script.length; i++) h.emit({ id: 42, i, url: 'segment-' + i + '.wav' })
  let previousTimer = [...h.timers][0]
  for (let i = 0; i < script.length; i++) {
    assert.equal(h.plays.length, i + 1, 'playback remains sequential')
    h.startPlayback(i)
    assert.equal(h.timers.size, 1)
    const timer = [...h.timers][0]
    assert.notEqual(timer, previousTimer, 'a segment start renews the watchdog instead of inheriting a whole-reply deadline')
    assert.equal(timer.delay, 240000)
    previousTimer = timer
    h.endPlayback(i)
    await flush()
  }
  assert.equal(await pending, true)
  assert.equal(h.plays.length, script.length)
  assert.equal(h.started.length, script.length)
  assert.deepEqual(h.credits.map(credit => credit.i), script.map((_, i) => i))
  assert.deepEqual(h.captions.map(caption => caption.text), script.map(segment => segment.say))
  assert.equal(h.timers.size, 0)
  assert.equal(h.listeners.size, 0)
})

test('interrupting a playing batch settles its promise without starting the queued segment', async () => {
  const h = rendererHarness({ holdPlayback: true })
  const pending = h.client.start([{ say: 'one', acts: [] }, { say: 'two', acts: [] }])
  h.handshake.resolve({ ok: true, id: 42, count: 2 })
  await flush()
  h.emit({ id: 42, i: 0, url: 'first.wav' })
  h.emit({ id: 42, i: 1, url: 'second.wav' })
  assert.deepEqual(h.plays, ['first.wav'])
  h.client.cancel()
  assert.equal(await pending, false)
  await flush()
  assert.deepEqual(h.plays, ['first.wav'])
  assert.deepEqual(h.cancelledRequests, ['request-current'])
  assert.equal(h.stopCalls(), 1)
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(h.client.state().waiters, 0)
})

for (const stage of ['handshake', 'segment']) {
  test('interrupting a batch waiting for its ' + stage + ' prevents late playback and settles immediately', async () => {
    const h = rendererHarness()
    const pending = h.client.start([{ say: 'one', acts: [] }, { say: 'two', acts: [] }])
    if (stage === 'segment') {
      h.handshake.resolve({ ok: true, id: 42, count: 2 })
      await flush()
    }
    h.client.cancel()
    assert.equal(await pending, false)
    h.handshake.resolve({ ok: true, id: 42, count: 2 })
    h.emit({ id: 42, i: 0, url: 'too-late.wav' })
    await flush()
    assert.equal(h.plays.length, 0)
    assert.equal(h.listeners.size, 0)
    assert.equal(h.timers.size, 0)
    assert.equal(h.client.state().waiters, 0)
  })
}

test('dynamic renderer keeps an empty tail parked, seals once, and settles after the final real playback', async () => {
  const h = rendererHarness({ dynamicMode: true, holdPlayback: true, holdBeforeStart: true })
  let stream = null
  let done = false
  const pending = h.client.start([], { dynamic: true, onDynamicReady: controller => { stream = controller } })
  pending.then(() => { done = true })
  await flush()
  assert.ok(stream, 'dynamic open exposes the host-owned append/seal controller')
  const first = await stream.append({ say: 'first', acts: [] })
  assert.equal(first.ok, true)
  h.emit({ id: 77, sessionId: 'dynamic-session', i: 0, url: 'first.wav' })
  await flush()
  assert.deepEqual(h.plays, ['first.wav'])
  assert.equal(h.playbackDelivery(0).final, false, 'an unsealed segment cannot claim final playback')
  h.startPlayback(0)
  h.endPlayback(0)
  await flush()
  assert.equal(done, false, 'an unsealed empty tail cannot settle the voice run')
  const second = await stream.append({ say: 'second', acts: [] })
  assert.equal(second.ok, true)
  h.emit({ id: 77, sessionId: 'dynamic-session', i: 1, url: 'second.wav' })
  await flush()
  assert.deepEqual(h.plays, ['first.wav', 'second.wav'])
  const sealed = await stream.seal()
  assert.equal(sealed.ok, true)
  assert.equal(done, false, 'seal records the final count but waits for real ended')
  h.startPlayback(1)
  assert.equal(h.playbackDelivery(1).final, false, 'a segment already opened before seal cannot retroactively claim final playback')
  h.endPlayback(1)
  assert.equal(await pending, true)
  assert.equal(done, true)
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
})

test('dynamic renderer cancellation revokes the stream and drops late segments', async () => {
  const h = rendererHarness({ dynamicMode: true })
  let stream = null
  const pending = h.client.start([], { dynamic: true, onDynamicReady: controller => { stream = controller } })
  await flush()
  assert.ok(stream)
  await stream.append({ say: 'first', acts: [] })
  h.emit({ id: 77, sessionId: 'dynamic-session', i: 0, url: 'first.wav' })
  await flush()
  assert.deepEqual(h.plays, ['first.wav'])
  h.client.cancel()
  assert.equal(await pending, false)
  h.emit({ id: 77, sessionId: 'dynamic-session', i: 1, url: 'late.wav' })
  await flush()
  assert.deepEqual(h.plays, ['first.wav'])
  assert.deepEqual(h.cancelledRequests, ['request-current'])
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
})
