'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { EventEmitter } = require('node:events')
const { fileURLToPath, pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
function production (relative, mocks, globals = {}) {
  const file = path.join(root, relative)
  const source = fs.readFileSync(file, 'utf8')
  const nativeRequire = createRequire(file)
  const module = { exports: {} }
  const run = vm.runInNewContext('(function (require, module, exports) {\n' + source + '\n})', {
    Buffer, URL, AbortController, AbortSignal, setTimeout, clearTimeout, Date, ...globals
  }, { filename: file })
  run(id => Object.hasOwn(mocks, id) ? mocks[id] : nativeRequire(id), module, module.exports)
  return module.exports
}

function harness (t, { memoryOnly = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-self-ledger-durable-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'self-ledger.jsonl')
  const faults = { readFailures: 0, append: '', reads: 0, appends: 0, onAppend: () => {} }
  const disk = {
    ...fs,
    readFileSync (target, ...args) {
      if (target === file) {
        faults.reads++
        if (faults.readFailures > 0) {
          faults.readFailures--
          throw Object.assign(new Error('isolated history read failure'), { code: 'EACCES' })
        }
      }
      return fs.readFileSync(target, ...args)
    },
    appendFileSync (target, data, ...args) {
      if (target === file) {
        faults.appends++
        faults.onAppend()
        if (faults.append) {
          const mode = faults.append
          faults.append = ''
          if (mode === 'partial') fs.appendFileSync(target, String(data).slice(0, 18), ...args)
          if (mode === 'complete-throw') fs.appendFileSync(target, data, ...args)
          throw Object.assign(new Error('isolated append failure'), { code: 'ENOSPC' })
        }
      }
      return fs.appendFileSync(target, data, ...args)
    }
  }
  const electron = memoryOnly ? {} : { app: { getPath: () => dir } }
  const reload = () => production('src/main/companion/selfLedger.js', { electron, 'node:fs': disk })
  const seed = rows => fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n')
  return { dir, file, faults, disk, electron, reload, seed, ledger: reload() }
}

const old = { at: new Date(2026, 10, 26, 23, 55).getTime(), roleId: 'role-a', text: 'isolated older action' }
const rowsOf = (ledger, roleId = 'role-a') => ledger.recentForContext(60, { roleId })

test('selfLedger recovers persisted role history after a one-shot read failure', t => {
  const h = harness(t)
  h.seed([old])
  h.faults.readFailures = 1
  assert.equal(rowsOf(h.ledger).length, 0)
  assert.equal(rowsOf(h.ledger).length, 1, 'a later read must recover, without a process restart')
  assert.match(rowsOf(h.ledger)[0], /isolated older action/)
  assert.equal(h.faults.reads, 2)
  assert.equal(h.faults.appends, 0)
})

test('selfLedger reconciles an append made before history recovery exactly once', t => {
  const h = harness(t)
  h.seed([old])
  h.faults.readFailures = 1
  assert.equal(h.ledger.record('isolated newer action', { roleId: 'role-a', at: old.at + 60000 }), true)
  const rows = rowsOf(h.ledger)
  assert.equal(rows.length, 2)
  assert.match(rows[0], /isolated newer action/)
  assert.match(rows[1], /isolated older action/)
  assert.equal(rowsOf(h.ledger).length, 2)
  assert.equal(rowsOf(h.reload()).length, 2)
  assert.equal(h.faults.appends, 1, 'history recovery never replays a recording or external action')
})

test('selfLedger failed append is unconfirmed while the actual action and old bytes remain intact', t => {
  const h = harness(t)
  h.seed([old])
  const before = fs.readFileSync(h.file, 'utf8')
  h.faults.append = 'throw'
  const accepted = h.ledger.record('isolated unsaved action', { roleId: 'role-a', at: old.at + 60000 })
  assert.equal(accepted, false, 'the compatibility boolean must not claim a successful file recording')
  assert.ok(rowsOf(h.ledger).some(line => line.includes('isolated unsaved action')), 'the action still happened')
  assert.equal(fs.readFileSync(h.file, 'utf8'), before)
  assert.equal(rowsOf(h.reload()).length, 1, 'no persistence is invented on restart')
  h.ledger.record('another actual action', { roleId: 'role-a' })
  assert.equal(h.faults.appends, 2, 'only the two explicit records can append')
  assert.equal(rowsOf(h.reload()).length, 2)
})

test('selfLedger exposes file success, unconfirmed append and legacy memory-only receipts', t => {
  const h = harness(t)
  assert.equal(typeof h.ledger.recordResult, 'function')
  const saved = h.ledger.recordResult('saved action', { roleId: 'role-a', at: old.at })
  assert.equal(saved.ok, true)
  assert.equal(saved.recorded, true)
  assert.equal(saved.persisted, true)
  assert.equal(saved.mode, 'file')
  assert.equal(JSON.parse(fs.readFileSync(h.file, 'utf8').trim()).id, saved.id)
  h.faults.append = 'throw'
  const failed = h.ledger.recordResult('unsaved action', { roleId: 'role-a' })
  assert.equal(failed.ok, false)
  assert.equal(failed.recorded, true)
  assert.equal(failed.persisted, false)
  assert.equal(failed.errorCode, 'ENOSPC')
  assert.equal(failed.reason, 'append-unconfirmed')
  assert.equal(h.ledger.recordResult(' ').recorded, false)
  const memory = harness(t, { memoryOnly: true })
  const ephemeral = memory.ledger.recordResult('memory-only action', { roleId: 'role-a' })
  assert.equal(ephemeral.ok, true)
  assert.equal(ephemeral.mode, 'memory')
  assert.equal(ephemeral.persisted, false)
  assert.equal(memory.ledger.record('legacy memory-only action'), true)
  assert.equal(memory.ledger.record(''), false)
  assert.equal(memory.faults.reads + memory.faults.appends, 0)
})

test('selfLedger preserves a partial failed tail and separates the next valid append', t => {
  const h = harness(t)
  h.seed([old])
  const before = fs.readFileSync(h.file, 'utf8')
  h.faults.append = 'partial'
  h.ledger.record('partial failed event', { roleId: 'role-a' })
  const partial = fs.readFileSync(h.file, 'utf8')
  assert.ok(partial.startsWith(before))
  h.ledger.record('next valid event', { roleId: 'role-a' })
  assert.ok(fs.readFileSync(h.file, 'utf8').startsWith(partial), 'failed bytes stay untouched')
  const restarted = rowsOf(h.reload())
  assert.ok(restarted.some(line => line.includes('next valid event')), 'a partial JSON tail cannot swallow the next event')
  assert.ok(restarted.some(line => line.includes(old.text)))
})

test('selfLedger reconciles a complete-but-unconfirmed append without duplicating or retrying it', t => {
  const h = harness(t)
  h.seed([old])
  h.faults.readFailures = 1
  h.faults.append = 'complete-throw'
  const accepted = h.ledger.record('uncertain actual action', { roleId: 'role-a', at: old.at + 60000 })
  const rows = rowsOf(h.ledger)
  assert.equal(rows.length, 2)
  assert.equal(rows.filter(line => line.includes('uncertain actual action')).length, 1)
  assert.equal(accepted, false, 'an exception remains unconfirmed even if its bytes reached the file')
  assert.equal(rowsOf(h.reload()).length, 2)
  assert.equal(h.faults.appends, 1)
})

test('selfLedger recovery preserves legacy duplicate occurrences, date and role boundaries', t => {
  const h = harness(t)
  h.seed([old, old, '{invalid legacy fragment', { ...old, roleId: 'role-b', text: 'other-role action' },
    { at: old.at, text: 'unscoped legacy action' }])
  h.faults.readFailures = 2
  assert.equal(rowsOf(h.ledger).length, 0)
  assert.equal(rowsOf(h.ledger).length, 0)
  const rows = rowsOf(h.ledger)
  assert.equal(rows.length, 2, 'distinct legacy occurrences cannot be text-deduplicated')
  assert.match(rows[0], /^\[2026-11-26 23:55\]/)
  assert.equal(rowsOf(h.ledger, 'role-b').length, 1)
  assert.equal(rowsOf(h.ledger, 'role-c').length, 0)
  assert.equal(h.ledger.recentForContext(60).length, 4)
})

function guardOf (h, logs, spawned, options = {}) {
  const net = options.net || { connect () {
    const socket = new EventEmitter()
    socket.setTimeout = () => {}
    socket.destroy = () => {}
    queueMicrotask(() => socket.emit('error', new Error('isolated closed port')))
    return socket
  } }
  const guard = production('src/main/im/napcat-guard.js', {
    electron: h.electron, 'node:fs': h.disk, 'node:net': net,
    '../companion/selfLedger': h.ledger,
    'node:child_process': {
      execSync: () => Buffer.from(''), execFile: () => {},
      spawn: (...args) => { spawned.push(args); return { pid: 312345, unref () {} } }
    }
  }, { process: { pid: 999999, kill: () => {} }, setTimeout: () => ({ unref () {} }) })
  const instance = guard.create({ getCfg: options.getCfg || (() => ({ wsUrl: 'ws://127.0.0.1:3001', napcatAutoStart: true, napcatCmd: path.join(h.dir, 'synthetic.exe') })),
    getRoleId: () => 'role-a', log: line => logs.push(line) })
  return { guard, instance }
}

test('the real NapCat guard consumes an unconfirmed ledger receipt without repeating its spawn', async t => {
  const h = harness(t)
  h.faults.append = 'throw'
  const logs = [], spawned = []
  const { instance: g } = guardOf(h, logs, spawned)
  const result = await g.ensureSpawned()
  assert.equal(result.ok, true, 'successful process launch is distinct from saving its memory')
  assert.equal(result.pid, 312345)
  assert.equal(spawned.length, 1)
  assert.equal(rowsOf(h.ledger).length, 1)
  assert.ok(logs.some(line => /亲手经历.*保存未确认/.test(line)), 'the production caller must consume the failed receipt')
  assert.equal((await g.ensureSpawned()).why, 'skip-alive')
  assert.equal(spawned.length, 1)
  assert.equal(h.faults.appends, 1)
})

test('NapCat state write failure cannot repeat a live spawn and recovers by saving only its known state', async t => {
  const h = harness(t), logs = [], spawned = []
  const stateFile = path.join(h.dir, 'napcat-guard.json')
  let fail = true
  h.disk.writeFileSync = (target, ...args) => {
    if (fail && String(target).startsWith(stateFile)) throw Object.assign(new Error('isolated state write failure'), { code: 'ENOSPC' })
    return fs.writeFileSync(target, ...args)
  }
  const { instance: g } = guardOf(h, logs, spawned)
  assert.equal((await g.ensureSpawned()).ok, true)
  assert.equal((await g.ensureSpawned()).why, 'skip-alive')
  assert.equal(spawned.length, 1)
  assert.ok(logs.some(line => /守护状态保存未确认/.test(line)))
  fail = false
  assert.equal((await g.ensureSpawned()).why, 'skip-alive')
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid, 312345)
  assert.equal(spawned.length, 1)
  assert.equal(h.faults.appends, 1, 'saving guard state cannot repeat its memory event')
})

test('NapCat refuses unreadable state instead of treating a possible live owner as an empty ledger', async t => {
  const h = harness(t), logs = [], spawned = []
  const stateFile = path.join(h.dir, 'napcat-guard.json'), bytes = '{"pid":'
  fs.writeFileSync(stateFile, bytes)
  const { instance: g } = guardOf(h, logs, spawned)
  assert.equal((await g.ensureSpawned()).why, 'state-unreadable')
  assert.equal(spawned.length, 0)
  assert.equal(fs.readFileSync(stateFile, 'utf8'), bytes)
  assert.equal(h.faults.appends, 0)
  fs.writeFileSync(stateFile, JSON.stringify({ pid: 0 }))
  assert.equal((await g.ensureSpawned()).ok, true, 'a repaired state can recover naturally')
  assert.equal(spawned.length, 1)
})

test('NapCat retries a transient state read without relaunching an already-live owner', async t => {
  const h = harness(t), logs = [], spawned = []
  const stateFile = path.join(h.dir, 'napcat-guard.json')
  fs.writeFileSync(stateFile, JSON.stringify({ pid: 312345, at: Date.now() }))
  let fail = true
  h.disk.readFileSync = (target, ...args) => {
    if (target === stateFile && fail) { fail = false; throw Object.assign(new Error('isolated state read failure'), { code: 'EACCES' }) }
    return fs.readFileSync(target, ...args)
  }
  const { instance: g } = guardOf(h, logs, spawned)
  assert.equal((await g.ensureSpawned()).why, 'state-unreadable')
  assert.equal((await g.ensureSpawned()).why, 'skip-alive')
  assert.equal(spawned.length, 0)
})

test('NapCat partial state write preserves the old bytes and cleans its temporary file', t => {
  const h = harness(t), logs = [], spawned = []
  const stateFile = path.join(h.dir, 'napcat-guard.json'), before = JSON.stringify({ pid: 42, at: 1000 })
  fs.writeFileSync(stateFile, before)
  h.disk.writeFileSync = (target, _bytes, ...args) => {
    if (String(target).startsWith(stateFile)) {
      fs.writeFileSync(target, 'partial state', ...args)
      throw Object.assign(new Error('isolated partial state write'), { code: 'ENOSPC' })
    }
    return fs.writeFileSync(target, _bytes, ...args)
  }
  const { guard } = guardOf(h, logs, spawned)
  const result = guard.writeState({ pid: 312345, at: Date.now() })
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before)
  assert.equal(result, false)
  assert.deepEqual(fs.readdirSync(h.dir), ['napcat-guard.json'])
  assert.equal(spawned.length, 0)
})

test('NapCat retains its live unsaved PID through settings changes, matching the global state-file ownership', async t => {
  const h = harness(t), logs = [], spawned = []
  const stateFile = path.join(h.dir, 'napcat-guard.json')
  const cfg = { wsUrl: 'ws://127.0.0.1:3001', napcatAutoStart: true, napcatCmd: path.join(h.dir, 'synthetic.exe') }
  h.disk.writeFileSync = (target, ...args) => {
    if (String(target).startsWith(stateFile)) throw Object.assign(new Error('isolated state write failure'), { code: 'ENOSPC' })
    return fs.writeFileSync(target, ...args)
  }
  const { instance: g } = guardOf(h, logs, spawned, { getCfg: () => cfg })
  assert.equal((await g.ensureSpawned()).ok, true)
  cfg.wsUrl = 'ws://localhost:3001/'
  assert.equal((await g.ensureSpawned()).why, 'skip-alive')
  cfg.napcatAutoStart = false
  assert.equal((await g.ensureSpawned()).why, 'skip-autostart-off')
  assert.equal(spawned.length, 1)
  assert.equal(h.faults.appends, 1)
})

test('NapCat cannot launch an old configuration after autostart changes during its port probe', async t => {
  const h = harness(t), logs = [], spawned = []
  const cfg = { wsUrl: 'ws://127.0.0.1:3001', napcatAutoStart: true, napcatCmd: path.join(h.dir, 'synthetic.exe') }
  let closeProbe
  const net = { connect () {
    const socket = new EventEmitter()
    socket.setTimeout = () => {}
    socket.destroy = () => {}
    closeProbe = () => socket.emit('error', new Error('isolated closed port'))
    return socket
  } }
  const { instance: g } = guardOf(h, logs, spawned, { getCfg: () => ({ ...cfg }), net })
  const pending = g.ensureSpawned()
  cfg.napcatAutoStart = false
  closeProbe()
  assert.equal((await pending).why, 'config-changed')
  assert.equal(spawned.length, 0)
  assert.equal(h.faults.appends, 0)
})

function wav () {
  const samples = 32000, bytes = Buffer.alloc(44 + samples * 2)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(32000, 24); bytes.writeUInt32LE(64000, 28); bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.round(Math.sin(i * Math.PI / 37) * 4000), 44 + i * 2)
  return bytes
}
function ttsOf (h, fetch, logs) {
  return production('src/main/companion/tts.js', {
    'node:fs': h.disk, './selfLedger': h.ledger, '../logger': { log: line => logs.push(line) },
    electron: { ...h.electron, net: { fetch }, session: { fromPartition: () => ({ setProxy: async () => {} }) } }
  })
}
const speech = signal => ({ provider: 'openai', baseUrl: 'https://synthetic.invalid/v1', roleId: 'role-a', text: 'テスト。', signal,
  fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'synthetic.wav' } })

test('TTS local fallback failure never records a completed voice switch', async t => {
  const h = harness(t), logs = []
  let requests = 0
  const tts = ttsOf(h, async () => { requests++; return { ok: false, status: 503, text: async () => 'isolated rejection' } }, logs)
  await assert.rejects(tts.speak(speech()), /503/)
  assert.equal(requests, 2)
  assert.equal(rowsOf(h.ledger).length, 0)
  assert.equal(h.faults.appends, 0)
})

test('TTS cancellation during fallback never records prepared audio or playback', async t => {
  const h = harness(t), logs = [], controller = new AbortController()
  let requests = 0
  const tts = ttsOf(h, async () => ++requests === 1
    ? { ok: false, status: 503, text: async () => 'isolated primary rejection' }
    : { ok: true, arrayBuffer: async () => { controller.abort(); return wav() } }, logs)
  await assert.rejects(tts.speak(speech(controller.signal)), { name: 'AbortError' })
  assert.equal(rowsOf(h.ledger).length, 0)
  assert.equal(h.faults.appends, 0)
})

test('TTS records only prepared audio after synthesis, and ledger failure never replays the synthesis', async t => {
  const h = harness(t), logs = [], appendRequestCounts = []
  let requests = 0
  h.faults.append = 'throw'
  h.faults.onAppend = () => appendRequestCounts.push(requests)
  const tts = ttsOf(h, async () => ++requests === 1
    ? { ok: false, status: 503, text: async () => 'isolated primary rejection' }
    : { ok: true, arrayBuffer: async () => wav() }, logs)
  const result = await tts.speak(speech())
  assert.equal(typeof result.url, 'string')
  assert.ok(fs.existsSync(fileURLToPath(result.url)))
  assert.equal(requests, 2)
  assert.deepEqual(appendRequestCounts, [2], 'recording happens after the fallback response')
  const rows = rowsOf(h.ledger)
  assert.equal(rows.length, 1)
  assert.match(rows[0], /(?:准备好|合成好)/)
  assert.doesNotMatch(rows[0], /继续说话|已经说|已播放/)
  assert.equal(rowsOf(h.ledger, 'role-b').length, 0)
  assert.ok(logs.some(line => /亲手经历.*保存未确认/.test(line)))
  assert.equal(rowsOf(h.reload()).length, 0, 'an unconfirmed failed append is never presented as durable')
})

test('recovered selfLedger facts reach the real Session provider only for their captured role', async t => {
  const h = harness(t)
  h.seed([old, { ...old, roleId: 'role-b', text: 'isolated other-role action' }])
  h.faults.readFailures = 1
  const imp = relative => import(pathToFileURL(path.join(root, 'src/assistant/core', relative)).href)
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(h.dir, 'isolated-core'))
  cfg.getConfig().provider = { type: 'mock', model: 'isolated-ledger-provider' }
  cfg.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setSelfLedger(roleId => h.ledger.recentForContext(10, { roleId }))
  t.after(() => mod.setSelfLedger(null))
  const prompts = []
  function session (roleId) {
    const s = new mod.Session({ id: roleId, name: roleId, persona: 'synthetic fixture', worldInfo: [], tools: [] })
    s.provider.chat = async request => {
      prompts.push(request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n'))
      return { content: 'Controlled response.', toolCalls: [] }
    }
    return s
  }
  const a = session('role-a')
  await a.send('synthetic question one')
  await a.send('synthetic question two')
  await session('role-b').send('synthetic question three')
  assert.equal(prompts.length, 3)
  assert.ok(!prompts[0].includes(old.text))
  assert.ok(prompts[1].includes(old.text), 'recovered history reaches the actual provider request')
  assert.ok(!prompts[1].includes('isolated other-role action'))
  assert.ok(prompts[2].includes('isolated other-role action'))
  assert.ok(!prompts[2].includes(old.text))
  assert.equal(h.faults.appends, 0)
})
