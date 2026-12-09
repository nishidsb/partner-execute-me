'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const active = require('../src/main/companion/activeCompanionship')
const { createPresence } = require('../src/main/companion/presence')
const { createSparkBus } = require('../src/main/companion/sparkBus')
const { createCuriosity } = require('../src/main/companion/curiosity')
const { create: createLocalTask } = require('../src/main/companion/localTalkTask')
const inner = require('../src/main/companion/inner')

async function world (t, patch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-quiet-own-work-'))
  const state = {
    input: { available: true, humanIdleMs: 20 * 60e3, humanAt: Date.now() - 20 * 60e3 },
    config: { curiosityOn: true }, sleeping: false, locked: false, focused: false, busy: false, game: false,
    resources: { cpuLoad: 0.1, gpuLoad: 0.1, freeBytes: 8 * 1024 ** 3, ageMs: 1 },
    ...patch
  }
  const requests = [], collects = [], spoken = []
  let distilled = 0, beforeReply = () => {}
  const server = http.createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    requests.push(JSON.parse(text))
    beforeReply()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const content = '做：回想自己记得的那段旧句\n想：如果把结尾收短一点，意思会更清楚。'
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close(); inner.setContext({ wsDir: '' }) })
  const presence = createPresence({
    idleSec: () => state.input.humanIdleMs == null ? -1 : state.input.humanIdleMs / 1000,
    inputFacts: () => state.input,
    sleepState: () => ({ sleepArmed: state.sleeping ? 1 : 0 }),
    inUse: () => false
  })
  presence.setContext({ roleId: 'quiet-role', dir })
  inner.setContext({ wsDir: dir, log: () => {} })
  const admission = ({ running = false } = {}) => active.decideSelfWorkAdmission({
    ...state, taskKind: 'self-work', running,
    modelAdmission: decision => active.resourceGate({
      ...state.resources, ...decision
    })
  })
  const task = createLocalTask({
    bus: { run: async (_kind, fn) => fn() },
    admission,
    route: () => ({ model: 'qwen3.5:4b', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' }),
    stopProof: async () => ({ stopped: true, method: 'controlled-loopback' })
  })
  const spark = createSparkBus()
  const curiosity = createCuriosity({
    cfgGet: () => state.config, localFree: () => true,
    eligibility: admission,
    expressionEligibility: () => active.expressionGate({ ...state, presence: presence.get() }),
    presence: presence.state,
    contextKey: () => dir + ':quiet-role',
    spark,
    collect: async options => {
      collects.push(options)
      return { memory: '自己以前写过一句短句。', fg: { name: 'private-editor', title: 'unobserved-title' }, subtitle: 'unobserved-subtitle' }
    },
    chat: args => task.run({ ...args, taskKind: 'self-work' }),
    note: (text, meta) => inner.noteSelf(text, meta),
    onAct: () => { distilled++ },
    say: async text => { spoken.push(text); return { displayed: true } },
    rand: () => 0
  })
  return { state, requests, collects, spoken, curiosity, spark, presence, task, notes: () => inner.selfLog(0),
    distilled: () => distilled, beforeReply: fn => { beforeReply = fn } }
}

test('healthy idle with unknown presence continues local own thought without observing the desktop or contacting the user', async t => {
  const w = await world(t)
  assert.equal(w.presence.state(), 'unknown')
  assert.equal(active.expressionGate({ ...w.state, presence: w.presence.get() }).ok, false)

  const result = await w.curiosity.once()
  assert.equal(result.ok, true)
  assert.equal(result.spoke, false)
  assert.equal(result.verified, false)
  assert.equal(w.requests.length, 1)
  assert.equal(w.requests[0].model, 'qwen3.5:4b')
  assert.deepEqual(w.collects, [{ selfOnly: true }])
  const prompt = JSON.stringify(w.requests[0].messages)
  assert.ok(!prompt.includes('unobserved-title'))
  assert.ok(!prompt.includes('unobserved-subtitle'))
  assert.ok(!prompt.includes('你一个人在这儿'))
  assert.ok(!prompt.includes('不在电脑前 /'))
  assert.equal(w.notes().length, 1)
  assert.equal(w.notes()[0].meta.evidence, 'unverified-model-output')
  assert.equal(w.distilled(), 0)
  assert.deepEqual(w.spoken, [])
  assert.equal(w.spark.status().claims.length, 0)
  assert.equal(w.task.status().quarantined, false)
})

test('unknown human location never overrides unavailable input, pause, sleep, lock, focus, chat, game or resource admission', async t => {
  const cases = [
    [{ input: { available: false, humanIdleMs: 20 * 60e3 } }, 'input-unavailable'],
    [{ input: { available: true, humanIdleMs: null } }, 'input-unknown'],
    [{ config: { curiosityOn: false } }, 'paused'],
    [{ config: { petPaused: true } }, 'paused'],
    [{ sleeping: true }, 'user-sleep'],
    [{ locked: true }, 'locked'],
    [{ focused: true }, 'focused'],
    [{ busy: true }, 'busy'],
    [{ game: true }, 'resource-busy'],
    [{ resources: { cpuLoad: 0.1, gpuLoad: 0.1, freeBytes: 1 * 1024 ** 3, ageMs: 1 } }, 'resource-busy']
  ]
  for (const [patch, why] of cases) {
    const w = await world(t, patch)
    const result = await w.curiosity.once()
    assert.equal(result.ok, false, why)
    assert.equal(result.why, why)
    assert.equal(w.requests.length, 0, why)
    assert.equal(w.collects.length, 0, why)
    assert.equal(w.notes().length, 0, why)
    assert.deepEqual(w.spoken, [], why)
    assert.equal(w.spark.status().claims.length, 0, why)
  }
})

test('input failure during local own thought discards the result and releases the shared activity claim', async t => {
  const w = await world(t)
  w.beforeReply(() => { w.state.input = { available: false, humanIdleMs: 20 * 60e3 } })
  const result = await w.curiosity.once()
  assert.equal(result.ok, false)
  assert.equal(result.why, 'input-unavailable')
  assert.equal(w.requests.length, 1)
  assert.equal(w.notes().length, 0)
  assert.deepEqual(w.spoken, [])
  assert.equal(w.spark.status().claims.length, 0)
  assert.equal(w.task.status().last.stopConfirmed, true)
})
