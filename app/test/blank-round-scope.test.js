'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { create, NOTE_FILE } = require('../src/main/companion/blankRound')

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function fixture (timerDeps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-scope-'))
  const roleA = { roleId: 'role-a', workspace: path.join(root, 'a') }
  const roleB = { roleId: 'role-b', workspace: path.join(root, 'b') }
  let current = roleA
  const started = deferred(), release = deferred()
  let request
  const done = []
  const blank = create({
    cfgGet: () => ({}),
    wsDir: () => current.workspace,
    scopeNow: () => current,
    idleSec: () => 3600,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    now: () => Date.parse('2026-11-28T18:00:00+08:00'),
    chatStream: async args => {
      request = args
      started.resolve()
      await release.promise
      // A provider may still settle normally after AbortSignal; the host must
      // reject this output independently instead of trusting abort to stop it.
      return { content: '角色甲这一轮的私人手记。' }
    },
    onDone: text => done.push(text),
    ...timerDeps
  })
  return {
    blank, roleA, roleB, root, started, release, done,
    switchTo: (scope, invalidate = true) => { if (invalidate) blank.invalidate(); current = scope },
    request: () => request,
    note: scope => path.join(scope.workspace, 'her-space', NOTE_FILE)
  }
}

for (const mode of ['role-switch', 'role-switch-back', 'stop']) {
  test('blank round rejects delayed note after ' + mode + ' without files, completion count or callback', async () => {
    const f = fixture()
    try {
      const pending = f.blank.runRound()
      await f.started.promise
      if (mode === 'stop') f.blank.stop()
      else {
        f.switchTo(f.roleB)
        if (mode === 'role-switch-back') f.switchTo(f.roleA)
      }
      assert.equal(f.request().signal.aborted, true)
      assert.equal(f.blank.status().running, true, 'unsettled provider still occupies this round')
      assert.equal((await f.blank.runRound()).why, 'busy', 'no second provider starts while old work is still unsettled')
      assert.match(f.request().toolExec('read_own_note', {}), /本轮已失效/)
      f.release.resolve()
      const result = await pending
      assert.equal(result.ok, false)
      assert.equal(result.why, 'stale-scope')
      assert.equal(result.written, false)
      assert.equal(fs.existsSync(f.note(f.roleA)), false)
      assert.equal(fs.existsSync(f.note(f.roleB)), false)
      assert.equal(f.blank.status().todayCount, 0)
      assert.equal(f.blank.status().running, false)
      assert.deepEqual(f.done, [])
    } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
  })
}

test('blank round checks the captured role and workspace even without an invalidation notification', async () => {
  const f = fixture()
  try {
    const pending = f.blank.runRound()
    await f.started.promise
    f.switchTo(f.roleB, false)
    f.release.resolve()
    assert.equal((await pending).why, 'stale-scope')
    assert.equal(fs.existsSync(f.note(f.roleA)), false)
    assert.equal(fs.existsSync(f.note(f.roleB)), false)
    assert.deepEqual(f.done, [])
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('current blank round reads and publishes only its original note and reports one completed write', async () => {
  const f = fixture()
  try {
    fs.mkdirSync(path.dirname(f.note(f.roleA)), { recursive: true })
    fs.writeFileSync(f.note(f.roleA), '角色甲的旧手记。', 'utf8')
    fs.mkdirSync(path.dirname(f.note(f.roleB)), { recursive: true })
    fs.writeFileSync(f.note(f.roleB), '角色乙的旧手记。', 'utf8')
    const pending = f.blank.runRound()
    await f.started.promise
    assert.match(f.request().toolExec('read_own_note', {}), /角色甲的旧手记/)
    f.release.resolve()
    const result = await pending
    assert.equal(result.ok, true)
    assert.equal(result.written, true)
    assert.match(fs.readFileSync(f.note(f.roleA), 'utf8'), /角色甲这一轮的私人手记/)
    assert.equal(fs.readFileSync(f.note(f.roleB), 'utf8'), '角色乙的旧手记。')
    assert.equal(f.blank.status().todayCount, 1)
    assert.deepEqual(f.done, ['角色甲这一轮的私人手记。'])
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('stop then start never revives the old request and permits a new round only after the old provider settles', async () => {
  const f = fixture()
  try {
    const old = f.blank.runRound()
    await f.started.promise
    f.blank.stop()
    f.blank.start()
    assert.equal((await f.blank.runRound()).why, 'busy')
    f.release.resolve()
    assert.equal((await old).why, 'stale-scope')
    assert.equal(fs.existsSync(f.note(f.roleA)), false)
    assert.equal((await f.blank.runRound()).written, true)
    assert.equal(f.blank.status().todayCount, 1)
    assert.deepEqual(f.done, ['角色甲这一轮的私人手记。'])
  } finally { f.blank.stop(); fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('a provider failure releases the current round without writing, counting completion or calling onDone', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-provider-failure-'))
  const done = []
  const blank = create({
    cfgGet: () => ({}),
    scopeNow: () => ({ roleId: 'role-a', workspace: root }),
    idleSec: () => 3600,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    chatStream: async () => { throw new Error('provider disconnected') },
    onDone: text => done.push(text)
  })
  try {
    const result = await blank.runRound()
    assert.equal(result.ok, false)
    assert.equal(result.why, 'provider-failed')
    assert.equal(blank.status().running, false)
    assert.equal(blank.status().todayCount, 0)
    assert.equal(fs.existsSync(path.join(root, 'her-space', NOTE_FILE)), false)
    assert.deepEqual(done, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('blank round exposes read-only memory search but refuses memory mutation and unadvertised tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-blank-tool-scope-'))
  const calls = []
  const blank = create({
    cfgGet: () => ({}), wsDir: () => root, scopeNow: () => ({ roleId: 'role-a', workspace: root }), idleSec: () => 3600,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    toolDefs: () => ['recall_memory', 'remember', 'forget'].map(name => ({ type: 'function', function: { name, parameters: {} } })),
    toolExec: (name, _args, scope) => { calls.push({ name, scope }); return '记忆结果' },
    chatStream: async () => ({ content: '写好手记。' })
  })
  try {
    const names = blank.defs().map(t => t.function.name)
    assert.ok(names.includes('recall_memory'))
    assert.ok(!names.includes('remember') && !names.includes('forget'))
    assert.equal(await blank.execTool('remember', { text: '未经允许的修改' }, { roleId: 'role-a', workspace: root,
      epoch: 0, spaceDir: path.join(root, 'her-space') }), '这个工具没有提供给留白回合。')
    assert.deepEqual(calls, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a retained interval callback cannot start work after stop or steal a new start generation', async () => {
  const scheduled = [], cleared = new Set()
  const f = fixture({
    setInterval: fn => {
      const timer = { fn, unref () {} }
      scheduled.push(timer)
      return timer
    },
    clearInterval: timer => { cleared.add(timer) }
  })
  try {
    f.blank.start()
    const old = scheduled[0]
    f.blank.stop()
    assert.equal(cleared.has(old), true)
    f.blank.scheduleNext(-1000)
    await old.fn()
    assert.equal(f.request(), undefined)

    f.blank.start()
    const current = scheduled[1]
    f.blank.scheduleNext(-1000)
    await old.fn()
    assert.equal(f.request(), undefined, 'old callback remains invalid after a new interval starts')
    const running = current.fn()
    await f.started.promise
    f.release.resolve()
    await running
    assert.equal(f.blank.status().todayCount, 1)
    assert.deepEqual(f.done, ['角色甲这一轮的私人手记。'])
  } finally { f.blank.stop(); fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('the blank host provides role scope and invalidates on assistant role, companion role and shutdown paths', () => {
  const host = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const blankHost = host.slice(host.indexOf('function startBlankRound'), host.indexOf('/* All self-experience sources'))
  assert.match(blankHost, /scopeNow: \(\) => \(\{ roleId: curRoleId\(\), workspace: curWsDir \}\)/)
  assert.match(blankHost, /memory\.execTool\(scope\.roleId, name, args\)/)
  const sync = host.slice(host.indexOf('function syncInner ('), host.indexOf('function switchChar ('))
  assert.match(sync, /blankInst\.invalidate\(\)/)
  const roleSwitch = host.slice(host.indexOf('onRoleSwitched: () => {'), host.indexOf('attentionStateNow:'))
  assert.match(roleSwitch, /blankInst\.invalidate\(\)/)
  const stop = host.slice(host.indexOf('function stop () {'), host.indexOf('function bootPet ()'))
  assert.match(stop, /blankInst\.stop\(\)/)
})
