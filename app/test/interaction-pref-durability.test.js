'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const root = path.join(__dirname, '..')
const before = process.env.PREF_DURABILITY_BEFORE
const prefPath = before ? path.join(before, 'interactionPref.js') : path.join(root, 'src/main/companion/interactionPref.js')
const pref = require(prefPath)
const imp = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)))
const source = fs.readFileSync(before ? path.join(before, 'assistant-index.js') : path.join(root, 'src/main/assistant/index.js'), 'utf8')
const hostStart = source.indexOf("    const pref = require('../companion/interactionPref')")
const hostEnd = source.indexOf('    /* 0.89.0 A2', hostStart)
assert.ok(hostStart >= 0 && hostEnd > hostStart)
const host = source.slice(hostStart, hostEnd)
const T = Date.now() - 10000
const makeWs = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pref-durable-'))
const fileOf = ws => path.join(ws, pref.FILE)
const cleanup = ws => fs.rmSync(ws, { recursive: true, force: true })
function fsWith (overrides) { return Object.assign(Object.create(fs), overrides) }
function fault (kind) {
  const error = () => Object.assign(new Error('fixture ' + kind), { code: 'EACCES' })
  if (kind === 'rename') return fsWith({ renameSync: () => { throw error() } })
  if (kind === 'read') return fsWith({ readFileSync: () => { throw error() } })
  return fsWith({ writeFileSync: (file, data, options) => {
    if (kind === 'partial') fs.writeFileSync(file, String(data).slice(0, 10), options)
    throw error()
  } })
}
function applyWords (ws, text, now = T, options = {}) {
  const items = pref.load(ws).items
  const got = pref.extract(text, { items, now })
  assert.equal(got.length, 1, 'fixture phrase must have one recognized scope')
  return pref.apply(ws, got[0], { source: 'chat', now, ...options })
}
function seed (ws, text = '以后别再追问我了') { return applyWords(ws, text) }

test('load keeps items API and distinguishes absent files from unavailable workspace', () => {
  const ws = makeWs()
  try {
    assert.deepEqual(pref.load(ws).items, [])
    assert.equal(pref.load(ws).ok, true)
    assert.equal(pref.load(ws).exists, false)
    assert.equal(pref.load('').ok, false)
  } finally { cleanup(ws) }
})

test('less → more → reset receipts describe only committed history, including direct load/save compatibility', () => {
  const ws = makeWs()
  try {
    const less = seed(ws)
    assert.equal(less.ok, true)
    assert.equal(less.committed, true)
    const more = applyWords(ws, '以后多问一点', T + 1)
    assert.equal(more.ok, true)
    assert.equal(more.superseded.id, less.added.id)
    const reset = applyWords(ws, '算了，当我没说过', T + 2)
    assert.equal(reset.ok, true)
    assert.equal(reset.committed, true)
    assert.equal(reset.added.action, 'reset')
    assert.equal(pref.allows(ws, 'question', T + 3).level, 'normal')
    const loaded = pref.load(ws)
    const saved = pref.save(ws, loaded)
    assert.equal(saved.ok, true)
    assert.equal(saved.committed, true)
    assert.equal(saved.items.length, 3)
    delete require.cache[require.resolve(prefPath)]
    assert.equal(require(prefPath).allows(ws, 'question', T + 3).level, 'normal')
    assert.deepEqual(fs.readdirSync(ws), [pref.FILE])
  } finally { cleanup(ws) }
})

for (const kind of ['write', 'partial', 'rename']) {
  test(kind + ' failure preserves durable ledger, returns no added/superseded and permits explicit retry', () => {
    const ws = makeWs()
    try {
      seed(ws)
      const original = fs.readFileSync(fileOf(ws), 'utf8')
      const result = applyWords(ws, '算了，当我没说过', T + 1, { fsApi: fault(kind) })
      assert.equal(result.ok, false)
      assert.equal(result.committed, false)
      assert.equal(result.added, null)
      assert.equal(result.superseded, null)
      assert.equal(result.items[0].supersededBy, '')
      assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), original)
      assert.equal(pref.allows(ws, 'question', T + 2).level, 'less')
      assert.deepEqual(fs.readdirSync(ws), [pref.FILE], 'partial temporary files must be cleaned')
      const retried = applyWords(ws, '算了，当我没说过', T + 3)
      assert.equal(retried.ok, true)
      assert.equal(pref.load(ws).items.length, 2)
      delete require.cache[require.resolve(prefPath)]
      assert.equal(require(prefPath).allows(ws, 'question', T + 4).level, 'normal')
    } finally { cleanup(ws) }
  })
}

const invalidShapes = [
  ['broken JSON', '{'], ['array root', '[]'], ['missing items', '{}'], ['nonarray items', '{"items":{}}'],
  ['null item', '{"items":[null]}'],
  ['unknown scope', JSON.stringify({ items: [{ id: 'bad', scope: 'unknown', action: 'more', at: T }] })],
  ['bad action', JSON.stringify({ items: [{ id: 'bad', scope: 'question', action: 'erase', at: T }] })],
  ['bad time', JSON.stringify({ items: [{ id: 'bad', scope: 'question', action: 'more', at: 'yesterday' }] })],
  ['bad retention', JSON.stringify({ items: [{ id: 'bad', scope: 'question', action: 'more', at: T, retention: 'unknown' }] })],
  ['bad supersession', JSON.stringify({ items: [{ id: 'bad', scope: 'question', action: 'more', at: T, supersededBy: {} }] })]
]
for (const [label, raw] of invalidShapes) {
  test(label + ': reads expose failure and both apply/save refuse overwriting the bad ledger', () => {
    const ws = makeWs()
    try {
      fs.writeFileSync(fileOf(ws), raw)
      assert.equal(pref.load(ws).ok, false)
      const result = pref.apply(ws, { scope: 'question', action: 'more', label: '多问' }, { now: T })
      assert.equal(result.ok, false)
      assert.equal(result.added, null)
      assert.equal(pref.save(ws, { items: [] }).ok, false)
      assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), raw)
      assert.deepEqual(fs.readdirSync(ws), [pref.FILE])
    } finally { cleanup(ws) }
  })
}

test('non-ENOENT read errors and real EISDIR refuse mutation; repaired storage can be retried', () => {
  const ws = makeWs()
  try {
    seed(ws)
    const original = fs.readFileSync(fileOf(ws), 'utf8')
    const opts = { fsApi: fault('read'), now: T + 1 }
    assert.equal(pref.load(ws, opts).ok, false)
    assert.equal(pref.apply(ws, { scope: 'question', action: 'more' }, opts).ok, false)
    assert.equal(pref.save(ws, { items: [] }, opts).ok, false)
    assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), original)
    fs.unlinkSync(fileOf(ws)); fs.mkdirSync(fileOf(ws))
    assert.equal(pref.load(ws).ok, false)
    assert.equal(pref.apply(ws, { scope: 'question', action: 'more' }, { now: T + 1 }).ok, false)
    assert.equal(fs.statSync(fileOf(ws)).isDirectory(), true)
    fs.rmdirSync(fileOf(ws)); fs.writeFileSync(fileOf(ws), original)
    assert.equal(applyWords(ws, '算了，当我没说过', T + 2).ok, true)
    assert.equal(pref.allows(ws, 'question', T + 3).level, 'normal')
  } finally { cleanup(ws) }
})

test('save rejects stale revisions rather than overwriting a newer preference', () => {
  const ws = makeWs()
  try {
    seed(ws)
    const stale = pref.load(ws)
    applyWords(ws, '以后多问一点', T + 1)
    const newer = fs.readFileSync(fileOf(ws), 'utf8')
    const result = pref.save(ws, stale)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'ledger-changed')
    assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), newer)
  } finally { cleanup(ws) }
})

async function hostSession (ws, text, options = {}) {
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(ws, 'core'))
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }
  cfg.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  const session = new mod.Session({ id: options.roleId || 'role-a', name: 'fixture', persona: '', worldInfo: [] })
  const logs = [], requests = []
  const observedPref = options.fsApi ? { ...pref,
    load: workspace => pref.load(workspace, { fsApi: options.fsApi }),
    apply: (workspace, item, opts) => pref.apply(workspace, item, { ...opts, fsApi: options.fsApi }) } : pref
  vm.runInNewContext(host, {
    t: text, turnScope: Object.freeze({ workspace: ws, roleId: options.roleId || 'role-a' }),
    session, log: msg => logs.push(msg), require: id => {
      assert.equal(id, '../companion/interactionPref')
      return observedPref
    }
  })
  session.provider.chat = async request => {
    requests.push(structuredClone(request.messages))
    return { content: '我会接着你现在的意思回应。', toolCalls: [] }
  }
  await session.send(text)
  return { logs, requests, system: requests[0][0].content }
}

test('production chat fragment → real Session provider: committed reset removes old question directive', async () => {
  const ws = makeWs()
  try {
    seed(ws)
    const result = await hostSession(ws, '算了，当我没说过')
    assert.equal(pref.allows(ws, 'question', Date.now()).level, 'normal')
    assert.ok(result.logs.some(log => log.startsWith('[chat] 相处偏好: 追问：恢复默认')))
    assert.doesNotMatch(result.system, /尚未可靠保存|他说过少追问：这一轮/)
  } finally { cleanup(ws) }
})

for (const [label, original, update] of [
  ['reset', '以后别再追问我了', '算了，当我没说过'],
  ['more', '以后别再追问我了', '以后多问一点'],
  ['less', '以后多问一点', '以后别再追问我了']
]) {
  test('production host + real Session: failed ' + label + ' reports current request, not durable success or the corresponding old directive', async () => {
    const ws = makeWs()
    try {
      seed(ws, original)
      const originalFile = fs.readFileSync(fileOf(ws), 'utf8')
      const result = await hostSession(ws, update, { fsApi: fault('rename') })
      assert.match(result.system, /他本轮明确提出新的相处要求/)
      assert.match(result.system, /这次改动尚未可靠保存/)
      assert.match(result.system, /本轮按新要求回应/)
      assert.doesNotMatch(result.system, /他说过少追问：这一轮|他希望多问一点：可以就/)
      assert.ok(result.logs.some(log => log.startsWith('[chat] 相处偏好未保存:')))
      assert.ok(result.logs.every(log => !log.startsWith('[chat] 相处偏好:')))
      assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), originalFile)
      delete require.cache[require.resolve(prefPath)]
      assert.equal(require(prefPath).allows(ws, 'question', Date.now()).level,
        original.includes('别') ? 'less' : 'more', 'no false persistent reset or supersession')
    } finally { cleanup(ws) }
  })
}

test('unreadable prior preferences + generic revoke: provider sees uncertainty and no fabricated cancel target', async () => {
  const ws = makeWs()
  try {
    fs.writeFileSync(fileOf(ws), '{')
    const result = await hostSession(ws, '算了，当我没说过')
    assert.match(result.system, /旧相处要求目前无法可靠读取/)
    assert.match(result.system, /不猜撤销对象/)
    assert.doesNotMatch(result.system, /他说过少追问：这一轮|他希望多问一点：可以就/)
    assert.equal(fs.readFileSync(fileOf(ws), 'utf8'), '{')
    assert.ok(result.logs.every(log => !log.startsWith('[chat] 相处偏好:')))
  } finally { cleanup(ws) }
})

test('production host keeps the frozen role workspace for failed and successful changes', async () => {
  const parent = makeWs(), a = path.join(parent, 'role-a'), b = path.join(parent, 'role-b')
  fs.mkdirSync(a); fs.mkdirSync(b)
  try {
    seed(a); seed(b, '以后多问一点')
    const beforeB = fs.readFileSync(fileOf(b), 'utf8')
    const failed = await hostSession(a, '算了，当我没说过', { roleId: 'role-a', fsApi: fault('write') })
    assert.match(failed.system, /尚未可靠保存/)
    assert.equal(fs.readFileSync(fileOf(b), 'utf8'), beforeB)
    await hostSession(a, '算了，当我没说过', { roleId: 'role-a' })
    assert.equal(pref.allows(a, 'question', Date.now()).level, 'normal')
    assert.equal(pref.allows(b, 'question', Date.now()).level, 'more')
    const resultB = await hostSession(b, '聊点别的', { roleId: 'role-b' })
    assert.match(resultB.system, /他希望多问一点：可以就/)
    assert.doesNotMatch(resultB.system, /尚未可靠保存/)
  } finally { cleanup(parent) }
})
