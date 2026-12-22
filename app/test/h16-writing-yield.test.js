'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const activity = require('../src/main/companion/activity')
const feedback = require('../src/main/companion/attemptFeedback')
const stageRunner = require('../src/main/companion/stageRunner')
const stageWriting = require('../src/main/companion/stageWriting')
const localTalkTask = require('../src/main/companion/localTalkTask')
const returns = require('../src/main/companion/activityReturn')
const vm = require('node:vm')

function fixture (t, result) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'h16-yield-'))
  const space = path.join(ws, 'space')
  fs.mkdirSync(space)
  const now = Date.parse('2026-12-22T10:00:00+08:00')
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  let calls = 0
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true }), now: () => now, monotonicNow: () => now,
    rand: () => 0.5, roleId: () => 'role-a', wsDir: () => ws, spaceDir: () => space,
    pickScene: () => 'write',
    writer: {
      route: () => ({ cloud: true }),
      open: () => ({ write: async args => { calls++; return typeof result === 'function' ? result(args) : result }, finish () {} })
    },
    inputSource: { snapshot: () => ({ available: true, humanSeq: 0, humanIdleMs: 0 }), on: () => () => {} },
    stage: { start () {}, done () {}, scene () {}, thinking () {}, appendText () {}, fileView () {} },
    spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) },
    workGate: () => ({ ok: true }), userBusy: () => false, sleep: async () => {},
    llm: {}, llmCfg: () => null, tastes: () => [], sharedBlock: () => '',
    log () {}
  })
  return { ws, runner, calls: () => calls, now }
}

test('H1.6 writing-yield from writer is an interruption, never a retry failure', async t => {
  const w = fixture(t, { content: '', reason: 'game-yield' })
  await w.runner.runSession()
  const cur = activity.current(w.ws)
  assert.equal(w.calls(), 1)
  assert.equal(cur.status, 'paused')
  assert.equal(cur.pauseWhy, 'game-yield')
  assert.match(cur.progress.text, /让位|保留/)
  assert.equal(feedback.build({ wsDir: w.ws, now: w.now + 1 }).hold, false)
})

test('H1.6 writing-yield gate denial before writer is structured as user return', async t => {
  const w = fixture(t, { content: 'should not be called' })
  // The writer result is irrelevant: workScopeAllowed denies the request before it runs.
  // This uses an input sequence change, the same owner signal used by production.
  let reads = 0
  const ws = w.ws
  const r = stageRunner.create({
    cfgGet: () => ({ stageOn: true }), now: () => w.now, monotonicNow: () => w.now,
    rand: () => 0.5, roleId: () => 'role-a', wsDir: () => ws, spaceDir: () => path.join(ws, 'space'),
    pickScene: () => 'write',
    writer: { route: () => ({ cloud: true }), open: () => ({ write: async () => { throw Error('must not run') }, finish () {} }) },
    inputSource: { snapshot: () => ({ available: true, humanSeq: reads++ === 0 ? 1 : 2, humanIdleMs: 0 }), on: () => () => {} },
    stage: { start () {}, done () {}, scene () {}, thinking () {}, appendText () {}, fileView () {} },
    spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) },
    workGate: () => ({ ok: true }), userBusy: () => false, sleep: async () => {}, llm: {}, llmCfg: () => null,
    tastes: () => [], sharedBlock: () => '', log () {}
  })
  // The initial snapshot is seq=1; subsequent snapshots are seq=2.
  await r.runSession()
  const cur = activity.current(ws)
  assert.equal(cur.status, 'paused')
  assert.ok(['human-return', 'user-talking'].includes(cur.pauseWhy))
  assert.equal(feedback.build({ wsDir: ws, now: w.now + 1 }).hold, false)
})

test('legacy ambiguous local pauses break failure streaks, never lock or abandon, and stay read only', t => {
  const w = fixture(t, { content: '' })
  const cur = activity.begin({ dir: w.ws, kind: 'write', roleId: 'role-a', now: w.now,
    goal: { type: 'work-unit' }, reason: 'synthetic manuscript' })
  const pause = (why, at) => {
    activity.resume(cur.activityId, { dir: w.ws, now: at - 1 })
    return activity.finish(cur.activityId, { dir: w.ws, status: 'paused', why, now: at })
  }
  let at = w.now
  for (let n = 0; n < 4; n++) pause('gen-failed', ++at)
  assert.equal(feedback.build({ wsDir: w.ws, now: ++at }).streak, 4)
  for (const why of ['local-writing-paused', 'local-4b-writing-unavailable']) {
    for (let n = 0; n < 6; n++) pause(why, ++at)
    const beforeLedger = fs.readFileSync(activity.ledgerFile(w.ws), 'utf8')
    const beforeCurrent = fs.readFileSync(activity.currentFile(w.ws), 'utf8')
    const out = feedback.build({ wsDir: w.ws, now: ++at })
    assert.equal(out.streak, 0, why)
    assert.equal(out.hold, false, why)
    assert.equal(out.abandon, false, why)
    assert.equal(returns.raiseTrouble(activity.current(w.ws), { now: at }), null, why)
    assert.doesNotMatch(activity.blockOf(activity.current(w.ws), { now: at }), /这次没写成/)
    assert.equal(fs.readFileSync(activity.ledgerFile(w.ws), 'utf8'), beforeLedger)
    assert.equal(fs.readFileSync(activity.currentFile(w.ws), 'utf8'), beforeCurrent)
  }
  pause('gen-failed', ++at)
  assert.equal(feedback.build({ wsDir: w.ws, now: ++at }).streak, 1,
    'the next genuine failed attempt starts a new chain')
})

// Exercise the actual private writer boundary without exposing a production
// testing API. Dependencies are the real modules; ctx is entirely synthetic.
function writerBoundary () {
  const filename = path.resolve(__dirname, '../src/main/companion/stageRunner.js')
  const source = fs.readFileSync(filename, 'utf8')
  const scope = { module: { exports: {} }, exports: {}, __dirname: path.dirname(filename),
    require: require('node:module').createRequire(filename), AbortSignal }
  vm.runInNewContext(source + '\nmodule.exports.testWriteUnit = writeUnit', scope, { filename })
  return scope.module.exports.testWriteUnit
}
const writeUnit = writerBoundary()
function writeContext (gate, write) {
  return { controller: new AbortController(), writingGate: gate, writer: { write }, interrupted: '', failed: '',
    pausedNote: '已保存第二段，下次从这里继续' }
}
for (const why of ['user-present', 'full-screen-policy', 'new-admission-denial', '']) {
  test('every admission denial yields with its own reason, including ' + JSON.stringify(why), async () => {
    let calls = 0
    const ctx = writeContext(() => ({ ok: false, why }), async () => { calls++; return { content: 'must not run' } })
    await assert.rejects(() => writeUnit(ctx, {}), /writing-yield/)
    assert.equal(calls, 0)
    assert.equal(ctx.interrupted, why || 'writing-yield')
    assert.equal(ctx.failed, '')
    assert.equal(ctx.pausedNote, '已保存第二段，下次从这里继续')
  })
}
test('runtimeAdmission denial stays interrupted after gate reopens and writer wraps the error', async () => {
  let allowed = true
  const ctx = writeContext(() => ({ ok: true }), async args => {
    allowed = false
    assert.equal(args.runtimeAdmission().ok, false)
    allowed = true
    throw Error('cloud-writing-failed')
  })
  await assert.rejects(() => writeUnit(ctx, { runtimeAdmission: () => ({ ok: allowed, why: 'future-runtime-policy' }) }), /cloud-writing-failed/)
  assert.equal(ctx.interrupted, 'future-runtime-policy')
  assert.equal(ctx.failed, '')
})
test('a final chunk denial cannot leak or commit after writingGate reopens', async () => {
  let allowed = true, displayed = 0
  const ctx = writeContext(() => ({ ok: allowed, why: 'user-present' }), async args => {
    allowed = false
    args.onDelta('private late prose')
    allowed = true
    return { content: 'private late prose' }
  })
  await assert.rejects(() => writeUnit(ctx, { onDelta: () => { displayed++ } }), /writing-yield/)
  assert.equal(ctx.interrupted, 'user-present')
  assert.equal(displayed, 0)
})

test('actual cloud writer preserves arbitrary gate denial through its transport catch', async () => {
  let gate = { ok: true }, charges = 0
  const writer = stageWriting.create({
    budget: { begin: () => ({ remaining: () => 2, charge: () => { charges++ }, finish () {} }) },
    bus: { isGamePeriod: () => false }, config: () => ({ apiBaseUrl: 'https://synthetic.invalid/v1', apiModel: 'fixture', apiKey: 'synthetic' }),
    isAway: () => false, models: () => [], resources: () => ({}), localTask: () => null, allowed: () => true,
    stream: async args => { args.beforeRequest(); gate = { ok: false, why: 'future-cloud-policy' }; return { content: 'private', finishReason: 'stop' } }
  }).open({ cloud: true })
  await assert.rejects(() => writer.write({ messages: [], runtimeAdmission: () => gate }), error =>
    error.code === 'WRITING_YIELD' && error.why === 'future-cloud-policy')
  assert.equal(charges, 1)
})

test('actual local writer tags arbitrary preflight and in-flight gate denials independently of stop proof', async () => {
  let requests = 0
  const make = admission => localTalkTask.create({
    bus: { run: async (kind, fn) => fn(), setBackgroundStopUnknown () {} },
    admission, route: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    stopProof: async () => ({ stopped: true }), fetchImpl: async () => { requests++; throw Error('must not request') }
  })
  const denied = await make(() => ({ ok: false, why: 'future-local-policy' })).run({ taskKind: 'writing' })
  assert.equal(denied.yielded, true)
  assert.equal(denied.yieldWhy, 'future-local-policy')
  assert.equal(requests, 0)
  let allowed = true, proofs = 0
  const task = localTalkTask.create({
    bus: { run: async (kind, fn) => fn(), setBackgroundStopUnknown () {} },
    admission: () => ({ ok: allowed, why: 'user-present' }),
    route: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    stopProof: async () => ({ stopped: ++proofs === 1 }),
    structuredChat: async args => { allowed = false; args.beforeRequest() }
  })
  const stopped = await task.run({ taskKind: 'writing', tools: [{ type: 'function' }], messages: [] })
  assert.equal(stopped.reason, 'stop-unconfirmed')
  assert.equal(stopped.yielded, true)
  assert.equal(stopped.yieldWhy, 'user-present')
  assert.equal(task.status().quarantined, true, 'yield classification cannot bypass provider stop quarantine')
  proofs = 0
  const failed = localTalkTask.create({
    bus: { run: async (kind, fn) => fn(), setBackgroundStopUnknown () {} },
    admission: () => ({ ok: true }), route: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    stopProof: async () => ({ stopped: ++proofs === 1 }),
    structuredChat: async () => { throw Error('synthetic transport failure') }
  })
  const broken = await failed.run({ taskKind: 'writing', tools: [{ type: 'function' }], messages: [] })
  assert.equal(broken.reason, 'stop-unconfirmed')
  assert.notEqual(broken.yielded, true, 'a real failed submitted request is not an environmental pause')
  assert.equal(failed.status().quarantined, true)
})

test('genuine transport, incomplete and empty outputs remain real failed attempts', async t => {
  for (const result of [
    { content: '', reason: 'transport-failed' },
    { content: '', reason: 'output-incomplete' },
    { content: '', reason: 'stop-unconfirmed', localTask: { stopConfirmed: false } },
    { content: '' }
  ]) {
    const w = fixture(t, result)
    await w.runner.runSession()
    const cur = activity.current(w.ws)
    assert.equal(cur.pauseWhy, result.reason ? 'gen-failed' : 'empty-output')
    assert.equal(feedback.build({ wsDir: w.ws, now: Date.now() + 1 }).streak, 1)
  }
})
