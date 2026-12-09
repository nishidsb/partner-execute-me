'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const llm = require('../src/main/companion/llm')
const { create } = require('../src/main/companion/localTalkTask')
const { createInferBus } = require('../src/main/companion/inferBus')

const tools = [{ type: 'function', function: { name: 'get_time', parameters: {} } }]
const messages = [{ role: 'user', content: '写一段手记。' }]

async function fixtureServer (t) {
  const posts = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    posts.push({ url: req.url, body: JSON.parse(body) })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const choice = posts.length === 1
      ? { delta: { content: '待核验的草稿。', tool_calls: [{ index: 0, id: 'time_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }
      : { delta: { content: '这轮不该继续生成。' }, finish_reason: 'stop' }
    res.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', posts }
}

for (const reason of ['present', 'paused', 'input-unavailable', 'stale-scope']) {
  test('tool-triggered ' + reason + ' denies the next POST before the polling watcher', { timeout: 5000 }, async t => {
    const server = await fixtureServer(t)
    let allowed = true, proofCalls = 0, executed = 0, cloudCalls = 0
    const deltas = []
    llm.setRouter({ auto: () => { cloudCalls++; return null }, fallback: () => { cloudCalls++; return null } })
    t.after(() => llm.setRouter(null))
    const task = create({
      bus: createInferBus(), admission: () => ({ ok: true }),
      route: () => ({ baseUrl: server.baseUrl, model: 'qwen3.5:4b' }),
      structuredChat: args => llm.chatStreamImpl(args),
      stopProof: async () => { proofCalls++; return { stopped: true, method: 'fixture-native-idle' } }
    })
    const result = await task.run({
      taskKind: 'self-work', selfWorkSource: 'blank', messages, tools,
      runtimeAdmission: () => allowed ? { ok: true } : { ok: false, why: reason },
      toolExec: () => { executed++; allowed = false; return '时间工具执行完毕。' },
      onDelta: value => deltas.push(value)
    })
    assert.equal(executed, 1)
    assert.equal(server.posts.length, 1, 'a return inside toolExec cannot submit another local round')
    assert.equal(result.content, '')
    assert.equal(result.reason, reason)
    assert.equal(result.localTask.reason, reason)
    assert.equal(result.localTask.discarded, true)
    assert.equal(result.localTask.stopConfirmed, true)
    assert.equal(proofCalls, 2, 'the shared task independently proves backend stop after discarding the loop')
    assert.equal(cloudCalls, 0)
    assert.deepEqual(deltas, [])
    assert.equal(task.status().quarantined, false)
  })
}

test('request-gate denial holds the strict shared slot until backend stop is proved', { timeout: 5000 }, async t => {
  const server = await fixtureServer(t)
  const bus = createInferBus()
  let allowed = true, proofCalls = 0, signal, startProof, releaseProof
  const checking = new Promise(resolve => { startProof = resolve })
  const proofPending = new Promise(resolve => { releaseProof = resolve })
  t.after(() => releaseProof())
  const task = create({
    bus, admission: () => ({ ok: true }), route: () => ({ baseUrl: server.baseUrl, model: 'qwen3.5:4b' }),
    structuredChat: args => { signal = args.signal; return llm.chatStreamImpl(args) },
    stopProof: async () => {
      if (++proofCalls === 1) return { stopped: true, method: 'before' }
      startProof()
      await proofPending
      return { stopped: true, method: 'after' }
    }
  })
  t.after(() => task.cancel())
  const pending = task.run({
    taskKind: 'self-work', selfWorkSource: 'blank', messages, tools,
    runtimeAdmission: () => allowed ? { ok: true } : { ok: false, why: 'present' },
    toolExec: () => { allowed = false; return '工具结束。' }
  })
  await checking
  assert.equal(signal.aborted, true)
  assert.equal(server.posts.length, 1)
  assert.equal(bus.status().computeActive, 1)
  assert.equal(task.status().active.reason, 'present')
  assert.equal((await task.run({})).reason, 'resource-busy')
  releaseProof()
  const result = await pending
  assert.equal(result.content, '')
  assert.equal(result.reason, 'present')
  assert.equal(result.localTask.stopConfirmed, true)
  assert.equal(bus.status().computeActive, 0)
  assert.equal(server.posts.length, 1)
})

test('LLM beforeRequest runs immediately before every round POST and denial never retries', async t => {
  const server = await fixtureServer(t)
  let checks = 0, toolCalls = 0
  await assert.rejects(() => llm.chatStreamImpl({
    baseUrl: server.baseUrl, model: 'qwen3.5:4b', messages, tools, requireTerminal: true,
    beforeRequest: () => { if (++checks === 2) throw new Error('request-gate-present') },
    toolExec: () => { toolCalls++; return '工具结束。' }
  }), /request-gate-present/)
  assert.equal(checks, 2)
  assert.equal(toolCalls, 1)
  assert.equal(server.posts.length, 1)
})

test('LLM beforeRequest can deny the initial POST without contacting any provider', async t => {
  const server = await fixtureServer(t)
  await assert.rejects(() => llm.chatStreamImpl({
    baseUrl: server.baseUrl, model: 'qwen3.5:4b', messages, tools, requireTerminal: true,
    beforeRequest: () => { throw new Error('request-gate-paused') }
  }), /request-gate-paused/)
  assert.equal(server.posts.length, 0)
})
