'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const llm = require('../src/main/companion/llm')
const { create } = require('../src/main/companion/localTalkTask')
const { decideSelfWorkAdmission } = require('../src/main/companion/activeCompanionship')

async function withServer (t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port + '/v1'
}

test('blank round tool loop uses the strict local task, fixed route, shared resource slot, and completed SSE rounds', async t => {
  const bodies = [], executed = []
  const baseUrl = await withServer(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (bodies.length === 1) {
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n')
    } else {
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '我翻了旧手记，想到了一个新的收尾。' }, finish_reason: 'stop' }] }) + '\n\n')
    }
  })
  const busCalls = [], proofCalls = [], deltas = []
  const task = create({
    bus: { run: async (kind, fn, opts) => { busCalls.push({ kind, opts }); return fn() } },
    admission: ({ running }) => ({ ok: true, running }),
    route: () => ({ baseUrl, model: 'qwen3.5:4b' }),
    structuredChat: args => llm.chatStreamImpl(args),
    stopProof: async request => { proofCalls.push(request); return { stopped: true, method: 'fixture-native-idle' } }
  })

  const result = await task.run({
    taskKind: 'self-work', messages: [{ role: 'user', content: '写手记' }], maxRounds: 99,
    tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }],
    toolExec: async name => { executed.push(name); return '2026-11-28 18:00' },
    onDelta: text => deltas.push(text)
  })

  assert.equal(result.content, '我翻了旧手记，想到了一个新的收尾。')
  assert.deepEqual(executed, ['get_time'])
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].model, 'qwen3.5:4b')
  assert.equal(bodies[0].reasoning_effort, 'none')
  assert.equal(bodies[0].think, false)
  assert.equal(bodies[1].messages.at(-1).role, 'tool')
  assert.deepEqual(deltas, ['我翻了旧手记，想到了一个新的收尾。'])
  assert.equal(busCalls[0].kind, 'llm')
  assert.equal(busCalls[0].opts.strict, true)
  assert.equal(task.status().last.stopConfirmed, true)
  assert.equal(task.status().quarantined, false)
  assert.equal(proofCalls.length, 1, 'verify prior runner idleness before the task starts')
})

test('missing SSE terminal marker is rejected and only accepted after the runner proves idle', async t => {
  let proof = 0, deltas = []
  const baseUrl = await withServer(t, async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '不完整的一句' } }] }) + '\n\n')
  })
  const task = create({
    bus: { run: async (_kind, fn) => fn() }, admission: () => ({ ok: true }),
    route: () => ({ baseUrl, model: 'qwen3.5:4b' }),
    structuredChat: args => llm.chatStreamImpl(args),
    stopProof: async () => ++proof === 1 ? { stopped: true, method: 'before' } : { stopped: true, method: 'after' }
  })
  const result = await task.run({ taskKind: 'self-work', messages: [{ role: 'user', content: '写手记' }],
    tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }], toolExec: () => '',
    onDelta: text => deltas.push(text) })
  assert.equal(result.content, '')
  assert.equal(result.localTask.discarded, true)
  assert.equal(result.localTask.stopConfirmed, true)
  assert.equal(task.status().quarantined, false)
  assert.deepEqual(deltas, [], 'partial text never reaches the diary outlet')
  assert.equal(proof, 2)
})

test('production blank host routes structured rounds through localTalkTask without cloud fallback', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const host = source.slice(source.indexOf('function startBlankRound'), source.indexOf('/* All self-experience sources'))
  assert.match(source, /structuredChat:\s*args\s*=>\s*llm\.chatStreamImpl\(args\)/)
  assert.match(host, /chatStream:\s*\(args\)\s*=>\s*chatForTalk\(\{\s*\.\.\.args,\s*taskKind:\s*'self-work',\s*selfWorkSource:\s*'blank'\s*\}\)/)
  assert.doesNotMatch(host, /chatStreamImpl\(args\)/)
})

for (const mode of ['truncated-tool', 'oversized-output', 'malformed-sse']) {
  test('strict structured generation rejects ' + mode + ' before any tool or output is adopted', async t => {
    let toolCalls = 0
    const baseUrl = await withServer(t, async (req, res) => {
      for await (const _chunk of req) { /* consume request */ }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (mode === 'truncated-tool') {
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'length' }] }) + '\n\n')
      } else if (mode === 'oversized-output') {
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '字'.repeat(5000) }, finish_reason: 'stop' }] }) + '\n\n')
      } else {
        res.end('data: {bad json}\n\ndata: ' + JSON.stringify({ choices: [{ delta: { content: '不能采纳' }, finish_reason: 'stop' }] }) + '\n\n')
      }
    })
    const task = create({ bus: { run: async (_kind, fn) => fn() }, admission: () => ({ ok: true }),
      route: () => ({ baseUrl, model: 'qwen3.5:4b' }), structuredChat: args => llm.chatStreamImpl(args),
      stopProof: async () => ({ stopped: true, method: 'fixture-idle' }) })
    const result = await task.run({ taskKind: 'self-work', tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }],
      messages: [{ role: 'user', content: '写手记' }], toolExec: () => { toolCalls++; return '时间' } })
    assert.equal(result.content, '')
    assert.equal(result.localTask.discarded, true)
    assert.equal(toolCalls, 0)
  })
}

test('final SSE data line without trailing newline still supplies the strict terminal proof', async t => {
  const baseUrl = await withServer(t, async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '一段完整手记。' }, finish_reason: 'stop' }] }))
  })
  const task = create({ bus: { run: async (_kind, fn) => fn() }, admission: () => ({ ok: true }),
    route: () => ({ baseUrl, model: 'qwen3.5:4b' }), structuredChat: args => llm.chatStreamImpl(args),
    stopProof: async () => ({ stopped: true, method: 'fixture-idle' }) })
  const result = await task.run({ taskKind: 'self-work', messages: [{ role: 'user', content: '写手记' }],
    tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }] })
  assert.equal(result.content, '一段完整手记。')
  assert.equal(result.localTask.stopConfirmed, true)
})

test('aborted structured round holds the shared slot until backend stop is proved and quarantines an unknown stop', async t => {
  let started, releaseProof, proofStarted, stopKnown = false, busHeld = false, blocked = false, checks = 0
  const submitted = new Promise(resolve => { started = resolve })
  const checking = new Promise(resolve => { proofStarted = resolve })
  const stopped = new Promise(resolve => { releaseProof = resolve })
  const baseUrl = await withServer(t, async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '暂不提交' } }] }) + '\n\n')
    started()
  })
  const task = create({
    bus: { run: async (_kind, fn) => { busHeld = true; try { return await fn() } finally { busHeld = false } }, setBackgroundStopUnknown: value => { blocked = value } },
    admission: () => ({ ok: true }), route: () => ({ baseUrl, model: 'qwen3.5:4b' }), structuredChat: args => llm.chatStreamImpl(args),
    stopProof: async () => { if (++checks === 1) return { stopped: true }; if (checks === 2) { proofStarted(); await stopped } return { stopped: stopKnown, method: 'controlled-proof' } }
  })
  const pending = task.run({ taskKind: 'self-work', messages: [{ role: 'user', content: '写手记' }],
    tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }] })
  await submitted
  task.cancel('cancelled')
  await checking
  assert.equal(busHeld, true)
  assert.equal((await task.run({})).reason, 'resource-busy')
  releaseProof()
  const result = await pending
  assert.equal(result.content, '')
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(task.status().quarantined, true)
  assert.equal(blocked, true)
  assert.equal((await task.run({})).reason, 'stop-unconfirmed')
  stopKnown = true
  assert.equal(await task.verifyStopped(), true)
  assert.equal(task.status().quarantined, false)
  assert.equal(blocked, false)
})

test('blank self-work has its own feature switch without enabling curiosity or stage writing', () => {
  const decide = (taskKind, config) => decideSelfWorkAdmission({ input: { available: true, humanIdleMs: 3600000 },
    taskKind, config, modelAdmission: ({ expression }) => expression })
  assert.equal(decide('blank', { curiosityOn: false, stageOn: false }).ok, true)
  assert.equal(decide('blank', { blankRoundOn: false }).ok, false)
  assert.equal(decide('blank', { petPaused: true }).ok, false)
  assert.equal(decide('self-work', { curiosityOn: false }).ok, false)
  assert.equal(decide('writing', { stageOn: false }).ok, false)
})

test('strict structured POST never retries before independent backend stop proof', async t => {
  let requests = 0, checks = 0
  const baseUrl = await withServer(t, async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++
    if (requests === 1) { res.writeHead(503); res.end('runner unavailable'); return }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '不应自动重试' }, finish_reason: 'stop' }] }) + '\n\n')
  })
  const task = create({ bus: { run: async (_kind, fn) => fn(), setBackgroundStopUnknown: () => {} }, admission: () => ({ ok: true }),
    route: () => ({ baseUrl, model: 'qwen3.5:4b' }), structuredChat: args => llm.chatStreamImpl(args),
    stopProof: async () => ({ stopped: ++checks === 1, method: 'fixture-proof' }) })
  const result = await task.run({ taskKind: 'self-work', messages: [{ role: 'user', content: '写手记' }],
    tools: [{ type: 'function', function: { name: 'get_time', parameters: {} } }] })
  assert.equal(requests, 1)
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(task.status().quarantined, true)
  assert.equal(checks, 2)
})
