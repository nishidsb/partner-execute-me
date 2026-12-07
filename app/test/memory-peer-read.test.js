'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')
const source = require('../src/shared/memorySource.cjs')
const old = '夸奖前先通知我', fresh = '以后夸奖不用提前通知，可以直接夸奖'
const unrelated = '隔离无关事实：收藏索引按主题整理'
const topic = '作品《测试手记》讨论开放结尾，这只是角色已记录的话题'
const unreadable = { code: 'MEMORY_LEDGER_UNREADABLE', retryable: true }
const imp = file => import(pathToFileURL(path.join(root, 'src/assistant/core', file)).href)

async function fixture (t, correctionIn = 'companion') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-peer-read-'))
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(dir, 'assistant'))
  cfg.getConfig().provider = { type: 'mock', model: 'isolated-peer-provider' }
  cfg.getConfig().languageGuard = false
  const store = await imp('memory/memoryStore.js')
  const character = require('../src/main/companion/character'), priorBase = character.base
  character.base = () => path.join(dir, 'companion')
  const electronPath = require.resolve('electron'), priorElectron = require.cache[electronPath]
  require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => dir } } }
  const cm = require('../src/main/companion/memory'), role = 'peer-role'
  t.after(() => {
    character.base = priorBase
    if (priorElectron) require.cache[electronPath] = priorElectron
    else delete require.cache[electronPath]
    fs.rmSync(dir, { recursive: true, force: true })
  })
  store.memory.add(role, old, { cat: 'promise', importance: 5 })
  cm.addEvent(role, { text: old, cat: 'promise', importance: 5 })
  if (correctionIn === 'companion') cm.observeUser(role, fresh, { source: 'user:desktop' })
  else store.observeUser(role, fresh, { source: 'user:chat' })
  store.memory.add(role, unrelated, { importance: 5 })
  cm.addEvent(role, { text: unrelated, importance: 5 })
  const envelope = source.create({ roleId: role, workspace: path.join(dir, 'assistant/workspaces', role),
    jobId: 'peer-read-topic', policy: 'reported-content', sources: [{ id: 's1', origin: 'character-utterance', world: 'utterance',
      subject: role, at: Date.now(), recordRef: 'isolated:document-topic', text: topic }] })
  store.mergeCandidate(role, [{ text: '开放结尾的作品话题', sourceRefs: [{ source: 's1', quote: topic }] }], Date.now(), { memorySource: envelope })
  const coreFile = path.join(dir, 'assistant/memory', role + '.json')
  const petFile = path.join(dir, 'companion', role, 'memory.json')
  return { dir, cfg, store, cm, role, coreFile, petFile }
}

async function withFault (file, mode, run) {
  const original = fs.readFileSync
  fs.readFileSync = function (target, ...args) {
    if (target === file) {
      if (mode === 'io') throw Object.assign(new Error('isolated peer failure'), { code: 'EACCES' })
      if (mode === 'json') return '{invalid-json'
      if (mode === 'shape') return '{"events":{},"facts":{}}'
      if (mode === 'row') return '{"events":[null],"facts":[null]}'
    }
    return original.call(this, target, ...args)
  }
  try { return await run() } finally { fs.readFileSync = original }
}

for (const mode of ['io', 'json', 'shape', 'row']) {
  test('core peer ' + mode + ' is an explicit recoverable error, never an empty revision set', async t => {
    const h = await fixture(t)
    const before = fs.readFileSync(h.coreFile), peerBefore = fs.readFileSync(h.petFile)
    await withFault(h.petFile, mode, async () => {
      assert.throws(() => h.store.memory.projectText(h.role, old), unreadable)
      assert.throws(() => h.store.memory.projectText(h.role, ''), unreadable)
      assert.throws(() => h.store.memory.effective(h.role), unreadable)
      assert.throws(() => h.store.memory.recallForPrompt(h.role, unrelated), unreadable)
      const raw = h.store.memory.list(h.role)
      assert.ok(raw.some(row => row.text === unrelated))
      assert.ok(raw.some(row => row.cat === 'source-memory' && row.text.includes('测试手记')))
    })
    assert.deepEqual(fs.readFileSync(h.coreFile), before)
    assert.deepEqual(fs.readFileSync(h.petFile), peerBefore)
    assert.equal(h.store.memory.projectText(h.role, old), '')
    assert.ok(h.store.memory.projectText(h.role, unrelated).includes(unrelated))
  })

  test('companion peer ' + mode + ' cannot revive an old rule in summary or recall', async t => {
    const h = await fixture(t, 'core')
    const before = fs.readFileSync(h.petFile), peerBefore = fs.readFileSync(h.coreFile)
    await withFault(h.coreFile, mode, async () => {
      assert.throws(() => h.cm.projectText(h.role, old), unreadable)
      assert.throws(() => h.cm.summaryText(h.role), unreadable)
      assert.throws(() => h.cm.recall(h.role, '夸奖'), unreadable)
      assert.ok(h.cm.get(h.role).events.some(row => row.text === unrelated))
    })
    assert.deepEqual(fs.readFileSync(h.petFile), before)
    assert.deepEqual(fs.readFileSync(h.coreFile), peerBefore)
    assert.equal(h.cm.projectText(h.role, old), '')
    assert.ok(h.cm.summaryText(h.role).includes(unrelated))
  })
}

test('a cold real Session refuses an unverified projection before history or provider mutation, then recovers', async t => {
  const h = await fixture(t), { Session } = await imp('core/session.js')
  const s = new Session({ id: h.role, name: 'synthetic role', persona: '', worldInfo: [], tools: [] })
  s.history = [{ role: 'assistant', content: old, at: 1000 }, { role: 'user', content: '无关历史仍可接续', at: 1001 }]
  let calls = 0, prompt
  s.provider.chat = async request => { calls++; prompt = request.messages; return { content: 'Controlled reply.', toolCalls: [] } }
  const history = JSON.stringify(s.history), before = fs.readFileSync(h.coreFile)
  await withFault(h.petFile, 'io', async () => {
    await assert.rejects(s.send('synthetic current question'), unreadable)
    assert.equal(calls, 0)
    assert.equal(JSON.stringify(s.history), history)
    assert.deepEqual(fs.readFileSync(h.coreFile), before)
  })
  await s.send('测试手记、开放结尾、收藏索引还记得吗')
  assert.equal(calls, 1)
  const system = prompt.filter(row => row.role === 'system').map(row => row.content).join('\n')
  assert.ok(!system.includes(old))
  assert.ok(system.includes(fresh))
  assert.ok(system.includes('测试手记'))
  assert.ok(system.includes(unrelated))
  assert.ok(JSON.stringify(prompt).includes('无关历史仍可接续'))
})

test('an unreadable own ledger cannot expose the other ledger obsolete rule through projection', async t => {
  const h = await fixture(t, 'core')
  await withFault(h.coreFile, 'io', async () => {
    assert.throws(() => h.store.memory.projectText(h.role, old), unreadable)
    assert.deepEqual(h.store.memory.list(h.role), [], 'raw audit-read shape remains compatible')
  })
  await withFault(h.petFile, 'io', async () => {
    assert.throws(() => h.cm.projectText(h.role, old), unreadable)
    assert.throws(() => h.cm.summaryText(h.role), unreadable)
  })
})

test('core write and remember/forget tools cannot claim commitment while peer authority is unreadable', async t => {
  const h = await fixture(t)
  const tools = await imp('tools/index.js')
  const before = fs.readFileSync(h.coreFile)
  await withFault(h.petFile, 'io', async () => {
    assert.throws(() => h.store.memory.add(h.role, 'an unsaved new fact'), unreadable)
    assert.throws(() => h.store.observeUser(h.role, '重新启用“' + old + '”的约定', { source: 'user:chat' }), unreadable)
    await assert.rejects(tools.default.exec('remember', { text: 'an unverified tool fact' }, { roleId: h.role, policy: { mode: 'never-ask' } }), unreadable)
    await assert.rejects(tools.default.exec('recall_memory', { query: '夸奖' }, { roleId: h.role }), unreadable)
    assert.deepEqual(fs.readFileSync(h.coreFile), before)
  })
})

test('companion writes return honest failures and do not fall back to a new fact or erase a record', async t => {
  const h = await fixture(t, 'core'), before = fs.readFileSync(h.petFile)
  await withFault(h.coreFile, 'io', async () => {
    assert.equal(h.cm.addEventResult(h.role, { text: 'unsaved companion fact' }).ok, false)
    assert.match(h.cm.execTool(h.role, 'remember', { text: 'unverified companion tool fact' }), /保存未确认/)
    assert.equal(h.cm.observeUser(h.role, '重新启用“' + old + '”的约定', { source: 'user:desktop' }), null)
    h.cm.extractFacts(h.role, '重新启用“' + old + '”的约定')
    const seq = h.cm.get(h.role).events.find(row => row.text === unrelated).seq
    assert.equal(h.cm.removeEvent(h.role, seq), 0)
    assert.deepEqual(fs.readFileSync(h.petFile), before)
  })
})

for (const when of ['before', 'after-first-completion']) test('consolidation retains pending and refuses peer failure ' + when, async t => {
  const h = await fixture(t)
  for (let i = 0; i < 4; i++) h.store.memory.extractTurn(h.role, 'ordinary turn ' + i, 'ordinary reply ' + i, Date.now() + i)
  const before = fs.readFileSync(h.coreFile)
  let calls = 0, fault = when === 'before'
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    if (file === h.petFile && fault) throw Object.assign(new Error('isolated consolidation peer failure'), { code: 'EACCES' })
    return read.call(this, file, ...args)
  }
  try {
    const result = await h.store.maybeConsolidate(h.role, { complete: async () => {
      calls++; fault = true; return JSON.stringify({ summary: 'controlled summary' })
    } })
    assert.equal(result, null)
    assert.equal(calls, when === 'before' ? 0 : 1)
  } finally { fs.readFileSync = read }
  assert.deepEqual(fs.readFileSync(h.coreFile), before)
})

test('a role-local fault does not disable other roles or a different data root with the same role id', async t => {
  const h = await fixture(t), other = 'unaffected-role'
  h.store.memory.add(other, unrelated)
  await withFault(h.petFile, 'io', async () => {
    assert.throws(() => h.store.memory.projectText(h.role, old), unreadable)
    assert.equal(h.store.memory.projectText(other, unrelated), unrelated)
    assert.ok(h.store.memory.add(other, 'another unaffected fact'))
    h.cfg.initDataDir(path.join(h.dir, 'another-root/assistant'))
    assert.ok(h.store.memory.add(h.role, 'a different root fact'))
    assert.equal(h.store.memory.projectText(h.role, unrelated), unrelated)
    h.cfg.initDataDir(path.join(h.dir, 'assistant'))
    assert.throws(() => h.store.memory.projectText(h.role, old), unreadable)
  })
})

test('core bare-array legacy peer and omitted optional arrays remain readable without rewriting bytes', async t => {
  const h = await fixture(t, 'core')
  const doc = JSON.parse(fs.readFileSync(h.coreFile, 'utf8'))
  for (const legacy of [doc.facts, { facts: doc.facts }]) {
    const before = JSON.stringify(legacy)
    fs.writeFileSync(h.coreFile, before)
    assert.equal(h.cm.projectText(h.role, old), '')
    assert.ok(h.cm.projectText(h.role, unrelated).includes(unrelated))
    assert.equal(fs.readFileSync(h.coreFile, 'utf8'), before)
  }
})

for (const name of ['writeMemoSources', 'curiosityMaterial']) test('real companion ' + name + ' cannot swallow an unreadable-policy gate', async t => {
  const h = await fixture(t, 'core')
  const host = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  const start = host.indexOf('function ' + name + ' '), end = host.indexOf('\n}', start) + 2
  const context = { memory: h.cm, curRoleId: () => h.role, curWsDir: path.join(h.dir, 'workspace'),
    cfg: () => ({ desktopAwarenessOn: true }), character: { get: () => ({ id: h.role, persona: 'synthetic' }) },
    inputSource: { singleton: { snapshot: () => ({ available: false }) } }, presenceState: () => 'unknown',
    screenText: { render: () => '' }, inner: { selfLog: () => [] }, sleepQuietNow: () => false,
    nudgeRec: {}, require: id => id === 'node:crypto' ? require(id) : id === '../assistant'
      ? { getSession: () => ({ session: { history: [] } }) } : { recent: () => [] } }
  const fn = vm.runInNewContext(host.slice(start, end) + '\n' + name, context)
  assert.doesNotThrow(() => fn({ selfOnly: true }))
  await withFault(h.coreFile, 'io', async () => assert.throws(() => fn({ selfOnly: true }), unreadable))
  assert.doesNotThrow(() => fn({ selfOnly: true }))
})

test('an own companion null row is unreadable authority, not an untyped projection exception', async t => {
  const h = await fixture(t)
  await withFault(h.petFile, 'row', async () => {
    assert.throws(() => h.cm.projectText(h.role, unrelated), unreadable)
    assert.throws(() => h.cm.summaryText(h.role), unreadable)
    assert.equal(h.cm.get(h.role).readError, 'memory-ledger-invalid')
  })
})

test('missing Electron is an explicit standalone mode; a configured adapter failure cannot downgrade to it', async t => {
  const h = await fixture(t, 'core'), electron = require.resolve('electron'), active = require.cache[electron]
  require.cache[electron] = { ...active, exports: '' }
  try {
    assert.equal(h.cm.projectText(h.role, unrelated), unrelated)
    assert.equal(h.cm.addEventResult(h.role, { text: 'standalone node fact' }).ok, true)
  } finally { require.cache[electron] = active }
  const getPath = active.exports.app.getPath
  active.exports.app.getPath = () => { throw new Error('isolated adapter unavailable') }
  try { assert.throws(() => h.cm.projectText(h.role, old), unreadable) }
  finally { active.exports.app.getPath = getPath }
  assert.equal(h.cm.projectText(h.role, old), '')
})

test('a peer becoming unreadable during provider completion cannot invoke a returned tool or commit a reply', async t => {
  const h = await fixture(t), { Session } = await imp('core/session.js'), registry = await imp('tools/registry.js')
  let effects = 0, calls = 0, broken = false
  registry.register({ name: 'peer_read_effect_probe', description: 'isolated probe', parameters: { type: 'object', properties: {} }, risk: 'low',
    exec: async () => { effects++; return 'isolated effect' } })
  const s = new Session({ id: h.role, name: 'synthetic', persona: '', worldInfo: [], tools: ['peer_read_effect_probe'] })
  s.provider.chat = async () => {
    calls++; broken = true
    return { content: '', toolCalls: [{ id: 'isolated-call', name: 'peer_read_effect_probe', arguments: '{}' }] }
  }
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    if (file === h.petFile && broken) throw Object.assign(new Error('isolated late peer failure'), { code: 'EACCES' })
    return read.call(this, file, ...args)
  }
  try {
    await assert.rejects(s.send('synthetic probe request', { policy: { mode: 'never-ask' } }), unreadable)
    assert.equal(calls, 1)
    assert.equal(effects, 0)
    assert.ok(!s.history.some(row => row.role === 'assistant'))
  } finally { fs.readFileSync = read }
})

test('failure introduced by a final filter cannot be saved or returned as a successful assistant reply', async t => {
  const h = await fixture(t), { Session } = await imp('core/session.js')
  const s = new Session({ id: h.role, name: 'synthetic', persona: '', worldInfo: [], tools: [] })
  let broken = false, calls = 0
  s.provider.chat = async () => { calls++; return { content: 'Controlled terminal reply.', toolCalls: [] } }
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    if (file === h.petFile && broken) throw Object.assign(new Error('isolated final peer failure'), { code: 'EACCES' })
    return read.call(this, file, ...args)
  }
  try {
    await assert.rejects(s.send('synthetic final probe', { outputFilter: text => { broken = true; return text } }), unreadable)
    assert.equal(calls, 1)
    assert.ok(!s.history.some(row => row.role === 'assistant'))
  } finally { fs.readFileSync = read }
})

for (const phase of ['before', 'after']) test('translation does not swallow ledger failure ' + phase + ' its provider call', async t => {
  const h = await fixture(t), { Session } = await imp('core/session.js')
  const s = new Session({ id: h.role, name: 'synthetic', persona: '', worldInfo: [], tools: [] })
  let calls = 0, broken = phase === 'before'
  s.provider.chat = async () => { calls++; broken = true; return { content: 'Controlled translation.', toolCalls: [] } }
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    if (file === h.petFile && broken) throw Object.assign(new Error('isolated translation peer failure'), { code: 'EACCES' })
    return read.call(this, file, ...args)
  }
  try {
    await assert.rejects(s.translate('synthetic text', 'English'), unreadable)
    assert.equal(calls, phase === 'before' ? 0 : 1)
  } finally { fs.readFileSync = read }
})

test('legacy unscoped PARTNER remains isolated and compatible without bypassing a named-role read failure', async t => {
  const h = await fixture(t), p = await imp('memory/partner.js')
  p.resetCache()
  h.cfg.getConfig().currentRole = h.role
  const globalFile = p.partnerFile(), namedFile = p.partnerFile(h.role)
  assert.equal(globalFile, path.join(h.dir, 'assistant/workspace/PARTNER.md'))
  assert.notEqual(globalFile, namedFile)
  await withFault(h.petFile, 'io', async () => {
    assert.doesNotThrow(() => p.remember('legacy global isolated note'))
    assert.ok(p.recall('legacy global').some(row => row.text.includes('legacy global isolated note')))
    assert.ok(p.buildPrompt().includes('legacy global isolated note'))
    assert.throws(() => p.remember('named role must remain blocked', { scope: h.role }), unreadable)
    assert.throws(() => p.recall('legacy', 5, h.role), unreadable)
    assert.throws(() => p.buildPrompt(h.role), unreadable)
    assert.equal(fs.existsSync(namedFile), false, 'a refused named projection cannot create or borrow the global workspace')
  })
  assert.equal(h.store.memory.projectText(h.role, old), '')
})
