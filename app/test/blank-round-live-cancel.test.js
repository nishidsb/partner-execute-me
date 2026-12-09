'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { create: createBlank, NOTE_FILE } = require('../src/main/companion/blankRound')
const { create: createTask } = require('../src/main/companion/localTalkTask')
const { createInferBus } = require('../src/main/companion/inferBus')
const llm = require('../src/main/companion/llm')

for (const transition of ['return', 'pause', 'input-failure', 'role-switch-back', 'stop']) {
  test('production blank modules cancel in-flight text on ' + transition + ' and keep unknown backend stop isolated', { timeout: 5000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-live-cancel-'))
    const roleA = { roleId: 'role-a', workspace: path.join(root, 'a') }
    const roleB = { roleId: 'role-b', workspace: path.join(root, 'b') }
    let current = roleA, idle = 3600, healthy = true, paused = false, done = 0, requests = 0, proofCalls = 0, knownStopped = false
    let submitted, verifying, releaseProof
    const started = new Promise(resolve => { submitted = resolve })
    const proving = new Promise(resolve => { verifying = resolve })
    const proofPending = new Promise(resolve => { releaseProof = resolve })
    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      requests++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '一段还在生成的文字' } }] }) + '\n\n')
      submitted()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const bus = createInferBus()
    const task = createTask({
      bus, admission: () => ({ ok: true }),
      route: () => ({ baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'qwen3.5:4b' }),
      structuredChat: args => llm.chatStreamImpl(args),
      stopProof: async () => {
        if (++proofCalls === 1) return { stopped: true, method: 'before' }
        if (proofCalls === 2) { verifying(); await proofPending }
        return { stopped: knownStopped, method: 'independent-fixture' }
      }
    })
    const blank = createBlank({
      cfgGet: () => ({ petPaused: paused }), scopeNow: () => current, wsDir: () => current.workspace,
      idleSec: () => idle, inputHealthy: () => healthy, inUse: () => false,
      localPick: () => ({ baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'qwen3.5:4b' }),
      chatStream: args => task.run({ ...args, taskKind: 'self-work', selfWorkSource: 'blank' }),
      onDone: () => { done++ }
    })
    t.after(() => { releaseProof(); blank.stop(); task.cancel(); server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }) })
    const pending = blank.runRound()
    await started
    if (transition === 'return') idle = 0
    if (transition === 'pause') paused = true
    if (transition === 'input-failure') healthy = false
    if (transition === 'role-switch-back') { blank.invalidate(); current = roleB; blank.invalidate(); current = roleA }
    if (transition === 'stop') blank.stop()
    await proving
    assert.equal(bus.status().computeActive, 1, 'client cancellation keeps the shared slot while stop proof is pending')
    assert.equal(blank.status().running, true)
    assert.equal((await blank.runRound()).why, 'busy')
    releaseProof()
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.written, false)
    assert.equal(task.status().quarantined, true)
    assert.equal(bus.status().backgroundStopUnknown, true)
    assert.equal((await task.run({})).reason, 'stop-unconfirmed')
    assert.equal(blank.status().todayCount, 0)
    assert.equal(done, 0)
    for (const scope of [roleA, roleB]) assert.equal(fs.existsSync(path.join(scope.workspace, 'her-space', NOTE_FILE)), false)
    assert.equal(requests, 1)
    knownStopped = true
    assert.equal(await task.verifyStopped(), true)
    assert.equal(bus.status().backgroundStopUnknown, false)
    assert.equal(requests, 1, 'stop verification never replays rejected work')
  })
}
