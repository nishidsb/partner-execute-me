'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
let modules
async function sandbox (t) {
  if (!modules) {
    const cfg = await import(pathToFileURL(path.join(root, 'src/assistant/core/config.js')).href)
    const store = await import(pathToFileURL(path.join(root, 'src/assistant/core/memory/memoryStore.js')).href)
    modules = { cfg, store }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-core-durable-'))
  modules.cfg.initDataDir(dir)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const role = 'durable-role', file = path.join(dir, 'memory', role + '.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return { ...modules, dir, role, file }
}

function readFailure () {
  const error = new Error('injected core-memory read failure')
  error.code = 'EACCES'
  return error
}

test('core invalid JSON remains readable as an empty view, but every mutating API refuses to overwrite it', async t => {
  const { store: m, role, file } = await sandbox(t)
  const before = '{"facts":['
  fs.writeFileSync(file, before)
  assert.deepEqual(m.memory.list(role), [])
  assert.deepEqual(m.memory.recent(role), [])
  assert.deepEqual(m.memory.recallForPrompt(role, 'anything'), [])
  const writes = [
    () => m.addFact(role, 'new manual fact'),
    () => m.memory.add(role, 'new API fact'),
    () => m.observeUser(role, '以后不用提前说，可以直接夸我', { source: 'user:desktop' }),
    () => m.extractTurn(role, '我喜欢草莓牛奶。', '好呀。'),
    () => m.memory.extractTurn(role, '普通输入内容。', '普通回复内容。'),
    () => m.mergeCandidate(role, [{ text: 'model candidate', importance: 3 }]),
    () => m.forgetToolMemories(role, 'old memory'),
    () => m.memory.remove(role, 'old-id'),
    () => m.memory.removeBySeq(role, 1),
    () => m.memory.decaySweep(role),
    () => m.memory.clear(role)
  ]
  for (const write of writes) {
    assert.throws(write, { code: 'MEMORY_BASELINE_UNREADABLE' })
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  }
  let calls = 0
  assert.equal(await m.maybeConsolidate(role, { complete: async () => { calls++; return '{}' } }), null)
  assert.equal(calls, 0, 'invalid baseline cannot start even a stub provider request')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)])
})

test('core legacy bare arrays and omitted optional arrays migrate without losing old records', async t => {
  const { store: m, role, file } = await sandbox(t)
  const old = { id: 'legacy-id', text: 'old durable memory', at: Date.now(), seq: 1 }
  for (const baseline of [[old], { facts: [old] }]) {
    fs.writeFileSync(file, JSON.stringify(baseline))
    assert.deepEqual(m.memory.list(role), [old])
    assert.ok(m.addFact(role, 'fresh unrelated knowledge', { importance: 3 }))
    const actual = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(actual.facts[0], old)
    assert.equal(actual.facts.length, 2)
    assert.deepEqual(actual.pending, [])
    assert.deepEqual(actual.recent, [])
  }
})

test('core known fields with wrong types are rejected rather than normalized into writable empty arrays', async t => {
  const { store: m, role, file } = await sandbox(t)
  const baselines = [null, 'invalid-root', { facts: {} }, [null],
    { facts: [], pending: null }, { facts: [], pending: 'lost turns' }, { facts: [], pending: [null] },
    { facts: [], recent: null }, { facts: [], recent: {} }, { facts: [], recent: [null] }]
  for (const baseline of baselines) {
    const before = JSON.stringify(baseline)
    fs.writeFileSync(file, before)
    assert.throws(() => m.memory.clear(role), { code: 'MEMORY_BASELINE_UNREADABLE' }, before)
    assert.throws(() => m.addFact(role, 'must not normalize invalid fields'), { code: 'MEMORY_BASELINE_UNREADABLE' }, before)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  }
})

test('a missing core role is initialized normally and a one-shot I/O read failure cannot erase it', async t => {
  const { store: m, role, file } = await sandbox(t)
  const old = m.addFact(role, 'existing important memory', { importance: 5 })
  assert.ok(old)
  const before = fs.readFileSync(file, 'utf8'), read = fs.readFileSync
  let injected = false
  fs.readFileSync = function (target, ...args) {
    if (target === file && !injected) { injected = true; throw readFailure() }
    return read.call(this, target, ...args)
  }
  try { assert.throws(() => m.addFact(role, 'unsaved new memory'), { code: 'MEMORY_BASELINE_UNREADABLE' }) }
  finally { fs.readFileSync = read }
  assert.equal(injected, true)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.ok(m.addFact(role, 'retried new memory'))
  assert.deepEqual(m.memory.list(role).map(f => f.text), ['existing important memory', 'retried new memory'])
})

test('core final save rechecks its baseline, including clear which supplies a fresh empty object', async t => {
  const { store: m, role, file } = await sandbox(t)
  m.addFact(role, 'existing memory', { importance: 5 })
  const before = fs.readFileSync(file, 'utf8'), read = fs.readFileSync
  for (const [write, failAt] of [[() => m.addFact(role, 'new memory'), 2], [() => m.memory.clear(role), 1]]) {
    let reads = 0, injected = false
    fs.readFileSync = function (target, ...args) {
      if (target === file && ++reads === failAt) { injected = true; throw readFailure() }
      return read.call(this, target, ...args)
    }
    try { assert.throws(write, { code: 'MEMORY_BASELINE_UNREADABLE' }) }
    finally { fs.readFileSync = read }
    assert.equal(injected, true)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  }
  m.memory.clear(role)
  assert.deepEqual(m.memory.list(role), [])
})

test('core consolidation preserves the exact ledger when any current read boundary fails, then retries cleanly', async t => {
  const { store: m, role, file } = await sandbox(t)
  m.addFact(role, 'old protected memory', { importance: 5, cat: 'promise' })
  for (let i = 0; i < 5; i++) m.memory.extractTurn(role, '普通输入内容 ' + i, '普通回复内容 ' + i, 1000 + i)
  const before = fs.readFileSync(file, 'utf8'), read = fs.readFileSync
  // Initial read, first source check, second request input, second source
  // check, candidate merge input, pending-consumption input, final save guard.
  for (let failAt = 1; failAt <= 7; failAt++) {
    let reads = 0, injected = false, calls = 0
    fs.readFileSync = function (target, ...args) {
      if (target === file && ++reads === failAt) { injected = true; throw readFailure() }
      return read.call(this, target, ...args)
    }
    let result
    try {
      result = await m.maybeConsolidate(role, { complete: async () => ++calls === 1
        ? JSON.stringify({ summary: 'controlled local summary' }) : JSON.stringify({ entries: [] }) })
    } finally { fs.readFileSync = read }
    assert.equal(injected, true, 'read boundary ' + failAt)
    assert.equal(result, null, 'failed read must not settle consolidation at boundary ' + failAt)
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'all pending turns and protected facts survive boundary ' + failAt)
    assert.ok(calls <= 2)
    if (failAt === 1) assert.equal(calls, 0)
  }
  let calls = 0
  const result = await m.maybeConsolidate(role, { complete: async () => ++calls === 1
    ? JSON.stringify({ summary: 'controlled local summary' }) : JSON.stringify({ entries: [] }) })
  assert.equal(result.summary, 'controlled local summary')
  assert.equal(calls, 2)
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(after.pending.length, 1, 'only the four-turn batch is consumed')
  assert.equal(after.recent.length, 1)
  assert.equal(after.facts[0].text, 'old protected memory')
})

test('core partial temporary writes and rename failures throw, preserve old bytes, clean up and allow retry', async t => {
  const { store: m, role, file } = await sandbox(t)
  m.addFact(role, 'old durable fact', { importance: 5 })
  const before = fs.readFileSync(file, 'utf8'), write = fs.writeFileSync, rename = fs.renameSync
  for (const stage of ['temporary-write', 'rename']) {
    let injected = false
    if (stage === 'temporary-write') fs.writeFileSync = function (target, data, ...args) {
      if (String(target).startsWith(file + '.') && String(target).endsWith('.tmp')) {
        injected = true
        write.call(this, target, 'partial bytes', ...args)
        const error = new Error('injected temporary write failure'); error.code = 'EIO'; throw error
      }
      return write.call(this, target, data, ...args)
    }
    else fs.renameSync = function (from, to) {
      if (to === file) { injected = true; const error = new Error('injected rename failure'); error.code = 'EBUSY'; throw error }
      return rename.call(this, from, to)
    }
    try { assert.throws(() => m.addFact(role, 'unsaved attempt ' + stage), { code: stage === 'rename' ? 'EBUSY' : 'EIO' }) }
    finally { fs.writeFileSync = write; fs.renameSync = rename }
    assert.equal(injected, true)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)])
  }
  assert.ok(m.addFact(role, 'successful retry'))
  assert.deepEqual(m.memory.list(role).map(f => f.text), ['old durable fact', 'successful retry'])
})
