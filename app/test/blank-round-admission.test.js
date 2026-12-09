'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { create, NOTE_FILE } = require('../src/main/companion/blankRound')

function fixture () {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-admission-'))
  const state = { config: {}, healthy: true, idle: 3600, locked: false, sleep: false, busy: false, game: false }
  let calls = 0, done = 0, release, started
  const pending = new Promise(resolve => { release = resolve })
  const submitted = new Promise(resolve => { started = resolve })
  const blank = create({
    cfgGet: () => state.config,
    scopeNow: () => ({ roleId: 'role-a', workspace: root }),
    wsDir: () => root,
    inputHealthy: () => state.healthy,
    idleSec: () => state.idle,
    inUse: () => false,
    locked: () => state.locked,
    sleepQuiet: () => state.sleep,
    busy: () => state.busy,
    gameOn: () => state.game,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    chatStream: async () => { calls++; started(); await pending; return { content: '本轮写下的数字手记。' } },
    onDone: () => { done++ }
  })
  return { root, state, blank, submitted, release, calls: () => calls, done: () => done }
}

const changes = [
  ['input-unavailable', s => { s.healthy = false }],
  ['input-unknown', s => { s.idle = -1 }],
  ['locked', s => { s.locked = true }],
  ['paused', s => { s.config.petPaused = true }],
  ['off', s => { s.config.blankRoundOn = false }],
  ['sleep', s => { s.sleep = true }],
  ['busy', s => { s.busy = true }],
  ['game', s => { s.game = true }],
  ['present', s => { s.idle = 0 }]
]

for (const [reason, change] of changes) {
  test('blank admission blocks ' + reason + ' at tick/direct entry and rejects output when it changes during a request', async () => {
    const blocked = fixture(), delayed = fixture()
    try {
      change(blocked.state)
      blocked.release()
      await blocked.blank.tick()
      assert.equal(blocked.blank.status().lastWhy, reason)
      const refusal = await blocked.blank.runRound()
      assert.equal(refusal.why, reason)
      assert.equal(blocked.calls(), 0)
      assert.equal(blocked.done(), 0)
      assert.equal(fs.existsSync(path.join(blocked.root, 'her-space', NOTE_FILE)), false)

      const running = delayed.blank.runRound()
      await delayed.submitted
      change(delayed.state)
      delayed.release()
      const result = await running
      assert.equal(result.ok, false)
      assert.equal(result.why, reason)
      assert.equal(result.written, false)
      assert.equal(delayed.blank.status().todayCount, 0)
      assert.equal(delayed.done(), 0)
      assert.equal(fs.existsSync(path.join(delayed.root, 'her-space', NOTE_FILE)), false)
    } finally {
      blocked.release(); delayed.release()
      fs.rmSync(blocked.root, { recursive: true, force: true })
      fs.rmSync(delayed.root, { recursive: true, force: true })
    }
  })
}

test('failed note persistence is a failed round and cannot count or announce a completed artifact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-write-failure-'))
  const workspace = path.join(root, 'not-a-directory')
  fs.writeFileSync(workspace, 'retained original file', 'utf8')
  let done = 0
  const blank = create({
    cfgGet: () => ({}), wsDir: () => workspace,
    scopeNow: () => ({ roleId: 'role-a', workspace }),
    idleSec: () => 3600,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    chatStream: async () => ({ content: '这次没有存成功。' }),
    onDone: () => { done++ }
  })
  try {
    const result = await blank.runRound()
    assert.equal(result.ok, false)
    assert.equal(result.why, 'write-failed')
    assert.equal(result.written, false)
    assert.equal(blank.status().todayCount, 0)
    assert.equal(done, 0)
    assert.equal(fs.readFileSync(workspace, 'utf8'), 'retained original file')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('blank writing rejects larger, unrelated and non-loopback routes before calling the provider', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-route-'))
  let calls = 0
  try {
    for (const route of [
      { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:27b' },
      { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:0.8b' },
      { baseUrl: 'https://remote.example/v1', model: 'qwen3.5:4b' },
      { baseUrl: 'http://192.168.1.2:11434/v1', model: 'qwen3.5:4b' }
    ]) {
      const blank = create({
        cfgGet: () => ({}), wsDir: () => root, idleSec: () => 3600,
        localPick: () => route,
        chatStream: async () => { calls++; return { content: '不应请求。' } }
      })
      const result = await blank.runRound()
      assert.equal(result.ok, false)
      assert.equal(result.why, 'provider-unavailable')
    }
    assert.equal(calls, 0)
    assert.equal(fs.existsSync(path.join(root, 'her-space', NOTE_FILE)), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('the production blank host selects only the fixed local 4B route and supplies input health', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const host = source.slice(source.indexOf('function startBlankRound'), source.indexOf('/* All self-experience sources'))
  assert.match(host, /localPick: \(\) => localLlm\.pickTalk\(\)/)
  assert.match(host, /inputHealthy:.*inputSource\.singleton\.snapshot\(\)\.available/)
})
