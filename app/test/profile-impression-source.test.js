'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const appRoot = path.resolve(__dirname, '..')
let userData = process.env.NPC_A1_SANDBOX || os.tmpdir()
const electronPath = require.resolve('electron')
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => userData } } }
const character = require('../src/main/companion/character')
const memory = require('../src/main/companion/memory')
const profile = require('../src/main/profile')
const source = require('../src/main/profile/impressionSource')
const originalBase = character.base
const hostText = fs.readFileSync(path.join(appRoot, 'src/main/systemBridge.js'), 'utf8')
const hostSource = hostText.slice(hostText.indexOf('async function pcImpression ('), hostText.indexOf('\nasync function openApp'))
const sha = raw => crypto.createHash('sha256').update(raw).digest('hex')
const note = '合成用户的饮品偏好是无糖茶'
const raw = file => { try { return fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
function world(t) {
  const root = fs.mkdtempSync(path.join(process.env.NPC_A1_SANDBOX || os.tmpdir(), 'a1-case-'))
  const role = 'role-a', ws = path.join(root, 'assistant/workspaces', role)
  let currentRole = role, currentWs = ws
  userData = root; character.base = () => path.join(root, 'companion')
  const w = { root, role, ws, file: path.join(ws, 'pc/impression.md'), ledger: path.join(root, 'companion', role, 'memory.json'),
    core: path.join(root, 'assistant/memory', role + '.json'), current: () => currentRole === role && currentWs === ws,
    switchRole: id => { currentRole = id }, switchWorkspace: value => { currentWs = value },
    // Host-built provenance for the real current-user-turn token (the old
    // fixture never needed to model the real turn; typed evidence does).
    prov: (turnText, observedAt = Date.now()) => ({ v: 1, roleId: role, turnText, turnSha256: sha(turnText), observedAt }) }
  const context = { currentWs: () => currentWs, log() {}, require: name => name === './profile' ? profile : name === './companion/memory' ? memory
    : name === './companion/character' ? { get: () => ({ id: currentRole }) } : name === './assistant' ? { commitWorkspace() {} } : (() => { throw Error(name) })() }
  w.host = vm.runInNewContext('(' + hostSource + ')', context)
  w.apply = entry => profile.applyImpression(ws, entry, { roleId: role, memory, isCurrent: w.current })
  t.after(() => { character.base = originalBase; if (!process.env.NPC_A1_OBSERVATIONS) fs.rmSync(root, { recursive: true, force: true }) })
  return w
}
function observe(id, w, result, extra = {}) {
  const files = [w.file, w.ledger].map(file => { const text = raw(file); return { file: path.relative(w.root, file), bytes: text === null ? 0 : Buffer.byteLength(text), sha256: text === null ? null : sha(text), text } })
  if (process.env.NPC_A1_OBSERVATIONS) fs.appendFileSync(process.env.NPC_A1_OBSERVATIONS, JSON.stringify({ id, root: w.root, result, files, ...extra }) + '\n')
}
async function fault(method, predicate, run) {
  const old = fs[method], open = fs.openSync, rename = fs.renameSync, opened = new Map()
  let hits = 0, memoryRenames = 0, profileRenames = 0
  fs.openSync = function(file, ...args) { const fd = open.call(fs, file, ...args); opened.set(fd, String(file)); return fd }
  fs.renameSync = function(from, to) {
    const result = rename.call(fs, from, to)
    if (String(to).endsWith('memory.json')) memoryRenames++
    if (String(to).endsWith('impression.md')) profileRenames++
    return result
  }
  const delegate = fs[method]
  fs[method] = function(...args) {
    const details = { path: typeof args[0] === 'number' ? opened.get(args[0]) || '' : String(args[0]), destination: String(args[1] || ''), memoryRenames, profileRenames }
    if (!hits && predicate(details)) { hits++; throw Object.assign(new Error('injected-A1-' + method), { code: 'EIO' }) }
    return delegate.apply(fs, args)
  }
  try { return { result: await run(), hits } } finally { fs[method] = old; fs.openSync = open; fs.renameSync = rename }
}
test('real host source deletion removes its derivative from actual recall and summary', async t => {
  const w = world(t), a = await w.host({ note }); assert.equal(a.ok, true)
  assert.ok(memory.recall(w.role, '饮品', 8).some(e => e.text === note))
  const r = await w.host({ remove: note }); assert.equal(r.ok, true); assert.equal(r.removed, 1)
  assert.equal(profile.readImpression(w.ws), '')
  assert.ok(!memory.recall(w.role, '饮品', 8).some(e => e.text === note))
  assert.ok(!memory.summaryText(w.role, '').includes(note))
  assert.equal(memory.get(w.role).events.find(e => e.profileSource).status, 'revoked')
  observe('host-delete', w, r)
})
test('retry receipts, remove+note and explicit re-add preserve distinct source generations', async t => {
  const w = world(t), a = await w.host({ note }), again = await w.host({ note })
  assert.equal(again.duplicate, true); assert.equal(again.operationId, a.operationId); assert.equal(memory.get(w.role).events.length, 1)
  // remove+note is a correction: it now requires a verified explicit quote from
  // the current real user turn (host provenance, not model args).
  const turnText = '不用喝茶了，合成用户现在只喝温水。', quote = '合成用户现在只喝温水', ctx = { provenance: w.prov(turnText) }
  const replaced = await w.host({ remove: note, note: '合成用户现在喝温水', kind: 'explicit', quote }, ctx); assert.equal(replaced.ok, true)
  assert.equal(replaced.grantedKind, 'explicit'); assert.equal(replaced.downgraded, false)
  const retry = await w.host({ remove: note, note: '合成用户现在喝温水', kind: 'explicit', quote }, ctx); assert.equal(retry.operationId, replaced.operationId)
  const newer = await w.host({ note }); assert.equal(newer.ok, true)
  const copies = memory.get(w.role).events.filter(e => e.text === note)
  assert.equal(copies.length, 2); assert.notEqual(copies[0].profileSource.id, copies[1].profileSource.id)
  assert.equal(copies[0].status, 'revoked'); assert.equal(copies[1].status, undefined)
  observe('retry-replace-readd', w, newer)
})
for (const order of ['before', 'after']) test('independent identical source ' + order + ' profile insertion survives source deletion', t => {
  const w = world(t)
  if (order === 'before') assert.ok(memory.addEvent(w.role, { text: note, source: 'user:chat' }))
  assert.equal(w.apply({ note }).ok, true)
  if (order === 'after') assert.ok(memory.addEvent(w.role, { text: note, source: 'user:chat' }))
  const independent = memory.get(w.role).events.find(e => e.source === 'user:chat'), before = JSON.stringify(independent)
  const r = w.apply({ remove: note }); assert.equal(r.ok, true)
  assert.equal(JSON.stringify(memory.get(w.role).events.find(e => e.id === independent.id)), before)
  assert.ok(memory.recall(w.role, '饮品', 8).some(e => e.id === independent.id))
  observe('independent-' + order, w, r)
})
test('long notes sharing the old 120-character projection revoke only the selected source', t => {
  const w = world(t), prefix = '甲'.repeat(150), a = prefix + '乙', b = prefix + '丙'
  assert.equal(w.apply({ note: a }).ok, true); assert.equal(w.apply({ note: b }).ok, true)
  const events = memory.get(w.role).events
  assert.equal(events[0].text, events[1].text)
  const r = w.apply({ remove: a }); assert.equal(r.ok, true)
  const result = memory.get(w.role).events
  assert.equal(result[0].status, 'revoked'); assert.equal(result[1].status, undefined)
  assert.ok(profile.readImpression(w.ws).includes(b)); assert.ok(!profile.readImpression(w.ws).includes(a))
  observe('truncated-text-collision', w, r)
})
test('unproven legacy source conflicts before any deletion or memory mutation', t => {
  const w = world(t); fs.mkdirSync(path.dirname(w.file), { recursive: true })
  fs.writeFileSync(w.file, '# 旧印象\n\n- [2026-12-03] ' + note + '\n')
  memory.addEvent(w.role, { text: note, source: 'profile', importance: 4 })
  const before = [raw(w.file), raw(w.ledger)], r = w.apply({ remove: note })
  assert.equal(r.ok, false); assert.equal(r.error, 'legacy-source-ambiguous')
  assert.deepEqual([raw(w.file), raw(w.ledger)], before)
  observe('legacy-ambiguous', w, r)
})
for (const broken of ['profile', 'own-ledger', 'peer-ledger', 'source-metadata']) test('unreadable or malformed ' + broken + ' cannot be replaced by a successful empty baseline', t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const file = broken === 'own-ledger' ? w.ledger : broken === 'peer-ledger' ? w.core : w.file
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, broken === 'source-metadata' ? raw(w.file).replace(/ryza-impression-v([12]):[^ ]+/, 'ryza-impression-v$1:e30') : '{broken-A1')
  const before = [raw(w.file), raw(w.ledger), raw(w.core)], r = w.apply({ remove: note })
  assert.equal(r.ok, false); assert.deepEqual([raw(w.file), raw(w.ledger), raw(w.core)], before)
  observe('broken-' + broken, w, r)
})
test('legacy direct writer cannot strip identities from a managed impression', t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const before = raw(w.file), r = profile.writeImpression(w.ws, { remove: note })
  assert.equal(r.ok, false); assert.equal(raw(w.file), before)
  observe('no-identity-bypass', w, r)
})
test('current user correction still blocks a profile-derived obsolete rule', t => {
  const w = world(t)
  assert.ok(memory.observeUser(w.role, '以后夸奖不用提前通知，可以直接夸奖', { source: 'user:chat' }))
  const r = w.apply({ note: '夸奖前先通知我' })
  assert.equal(r.ok, false); assert.equal(r.error, 'superseded-memory'); assert.equal(raw(w.file), null)
  observe('user-revision-gate', w, r)
})
const stages = [
  ['prepare-temp-write', 'writeFileSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp')],
  ['prepare-temp-fsync', 'fsyncSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp')],
  ['prepare-ledger-rename', 'renameSync', d => d.destination.endsWith('memory.json')],
  ['profile-temp-write', 'writeFileSync', d => d.path.includes('impression.md.') && d.path.endsWith('.tmp')],
  ['profile-temp-fsync', 'fsyncSync', d => d.path.includes('impression.md.') && d.path.endsWith('.tmp')],
  ['profile-rename', 'renameSync', d => d.destination.endsWith('impression.md')],
  ['profile-readback', 'readFileSync', d => d.path.endsWith('impression.md') && d.profileRenames === 1],
  ['final-ledger-temp-write', 'writeFileSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp') && d.memoryRenames === 1 && d.profileRenames === 1],
  ['final-ledger-fsync', 'fsyncSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp') && d.memoryRenames === 1 && d.profileRenames === 1],
  ['final-ledger-rename', 'renameSync', d => d.destination.endsWith('memory.json') && d.memoryRenames === 1 && d.profileRenames === 1],
  ['final-ledger-readback', 'readFileSync', d => d.path.endsWith('memory.json') && d.memoryRenames === 2 && d.profileRenames === 1]
]
for (const [name, method, predicate] of stages) test('fault at ' + name + ' returns unconfirmed and a later retry safely settles the same requested deletion', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const failed = await fault(method, predicate, () => w.host({ remove: note }))
  assert.equal(failed.hits, 1, 'fault stage was actually reached'); assert.equal(failed.result.ok, false)
  observe('fault-' + name + '-before-retry', w, failed.result)
  const r = await w.host({ remove: note }); assert.equal(r.ok, true)
  assert.ok(!memory.recall(w.role, '饮品', 8).some(e => e.profileSource))
  assert.ok(!memory.summaryText(w.role, '').includes(note))
  observe('fault-' + name + '-after-retry', w, r)
})
test('lost final receipt is confirmed by retry without minting a second operation', t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const original = memory.profileFinish
  memory.profileFinish = (...args) => { const r = original(...args); return r.ok ? { ok: false, reason: 'injected-receipt-lost' } : r }
  let failed
  try { failed = w.apply({ remove: note }) } finally { memory.profileFinish = original }
  assert.equal(failed.ok, false)
  const count = memory.get(w.role).profileImpressions.operations.length, r = w.apply({ remove: note })
  assert.equal(r.ok, true); assert.equal(r.duplicate, true); assert.equal(r.operationId, failed.operationId)
  assert.equal(memory.get(w.role).profileImpressions.operations.length, count)
  observe('lost-applied-receipt', w, r)
})
test('a real child process resumes a prepared source commit and preserves newer independent memory', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const failed = await fault('writeFileSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp') && d.memoryRenames === 1 && d.profileRenames === 1, () => w.host({ remove: note }))
  assert.equal(failed.result.ok, false); assert.equal(failed.hits, 1)
  assert.ok(!memory.recall(w.role, '饮品', 8).some(e => e.profileSource), 'pending deletion suppresses its derivative')
  memory.addEvent(w.role, { text: '重启前新增的独立合成记录', source: 'user:chat' })
  const fixture = path.join(w.root, 'restart-input.json'); fs.writeFileSync(fixture, JSON.stringify({ root: w.root, role: w.role, ws: w.ws, appRoot, note }))
  const code = `const fs=require('fs'),path=require('path'),w=JSON.parse(fs.readFileSync(process.argv[1]));const ep=require.resolve('electron');require.cache[ep]={id:ep,filename:ep,loaded:true,exports:{app:{getPath:()=>w.root}}};const c=require(path.join(w.appRoot,'src/main/companion/character'));c.base=()=>path.join(w.root,'companion');const m=require(path.join(w.appRoot,'src/main/companion/memory')),p=require(path.join(w.appRoot,'src/main/profile'));const r=p.applyImpression(w.ws,{remove:w.note},{roleId:w.role,memory:m,isCurrent:()=>true});console.log(JSON.stringify({receipt:r,events:m.get(w.role).events,summary:m.summaryText(w.role,'')}));process.exitCode=r.ok?0:1;`
  const child = spawnSync(process.execPath, ['--max-old-space-size=768', '-e', code, fixture], { cwd: appRoot, encoding: 'utf8', windowsHide: true, timeout: 120000 })
  assert.equal(child.status, 0, child.stderr || child.stdout)
  const result = JSON.parse(child.stdout.trim()); assert.equal(result.receipt.recovered, true)
  assert.ok(result.events.some(e => e.text === '重启前新增的独立合成记录')); assert.ok(!result.summary.includes(note))
  observe('actual-process-restart', w, result.receipt, { childExit: child.status, childEvidence: result })
})
test('aborting an untouched source commit reloads the ledger and preserves a concurrent independent addition', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const before = raw(w.file), original = fs.writeFileSync; let injected = false
  fs.writeFileSync = function(file, ...args) {
    if (!injected && String(file).includes('impression.md.') && String(file).endsWith('.tmp')) {
      injected = true; memory.addEvent(w.role, { text: '准备之后新增的独立合成记录', source: 'user:chat' })
      throw Object.assign(new Error('injected-source-write-failure'), { code: 'EIO' })
    }
    return original.call(fs, file, ...args)
  }
  let r
  try { r = await w.host({ remove: note }) } finally { fs.writeFileSync = original }
  assert.equal(r.ok, false); assert.equal(raw(w.file), before)
  const doc = memory.get(w.role)
  assert.ok(doc.events.some(e => e.text === '准备之后新增的独立合成记录'))
  assert.equal(doc.profileImpressions.operations.at(-1).state, 'aborted')
  assert.ok(memory.recall(w.role, '饮品', 8).some(e => e.profileSource))
  observe('precise-abort-preserves-later', w, r)
})
for (const change of ['role', 'workspace']) test('scope ' + change + ' invalidated before source rename cannot write a new scope', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const control = path.join(w.root, 'control', 'sentinel.txt'); fs.mkdirSync(path.dirname(control), { recursive: true }); fs.writeFileSync(control, 'unchanged-control')
  const before = raw(w.file), old = fs.writeFileSync; let switched = false
  fs.writeFileSync = function(file, ...args) {
    const r = old.call(fs, file, ...args)
    if (!switched && String(file).includes('impression.md.') && String(file).endsWith('.tmp')) {
      switched = true
      if (change === 'role') w.switchRole('role-b'); else w.switchWorkspace(path.join(w.root, 'other-workspace'))
    }
    return r
  }
  let r
  try { r = await w.host({ remove: note }) } finally { fs.writeFileSync = old }
  assert.equal(switched, true); assert.equal(r.ok, false); assert.equal(raw(w.file), before); assert.equal(raw(control), 'unchanged-control')
  assert.equal(fs.existsSync(path.join(w.root, 'companion/role-b')), false)
  assert.equal(fs.existsSync(path.join(w.root, 'other-workspace')), false)
  observe('stale-' + change, w, r, { controlSha256: sha(raw(control)) })
})
test('recovery refuses a changed profile rather than overwriting later source edits', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const failed = await fault('writeFileSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp') && d.memoryRenames === 1 && d.profileRenames === 1, () => w.host({ remove: note }))
  assert.equal(failed.result.ok, false)
  fs.appendFileSync(w.file, '\n> 外部合成编辑，不能被旧前镜像覆盖\n')
  const before = [raw(w.file), raw(w.ledger)], r = w.apply({ remove: note })
  assert.equal(r.ok, false); assert.equal(r.error, 'profile-commit-conflict')
  assert.deepEqual([raw(w.file), raw(w.ledger)], before)
  const op = memory.get(w.role).profileImpressions.operations.at(-1)
  const aborted = memory.profileAbort(w.role, op.plan.id, () => true)
  assert.equal(aborted.ok, false); assert.equal(aborted.reason, 'profile-rollback-conflict')
  observe('recovery-and-rollback-conflict', w, r)
})
test('pending deletion is also invalid in the actual core peer projection without modifying the core writer', async t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const failed = await fault('writeFileSync', d => d.path.includes('memory.json.') && d.path.endsWith('.tmp') && d.memoryRenames === 1 && d.profileRenames === 1, () => w.host({ remove: note }))
  assert.equal(failed.result.ok, false); assert.equal(failed.hits, 1)
  const { pathToFileURL } = require('node:url')
  const cfg = await import(pathToFileURL(path.join(appRoot, 'src/assistant/core/config.js')).href)
  cfg.initDataDir(path.join(w.root, 'assistant'))
  const store = await import(pathToFileURL(path.join(appRoot, 'src/assistant/core/memory/memoryStore.js')).href)
  const current = store.memory.effective(w.role)
  observe('pending-core-peer-projection', w, failed.result, { coreEffective: current })
  assert.ok(!current.some(e => e.profileSource && e.text === note), 'a prepared deletion must not remain active in the peer reader')
  assert.equal(raw(w.core), null, 'the peer check must not create or rewrite the core ledger')
})
test('impression tool section and other prompt consumers do not expose internal source metadata', t => {
  const w = world(t); assert.equal(w.apply({ note }).ok, true)
  const views = { section: profile.readSection(w.ws, 'impression'), prompt: profile.promptBlock(w.ws), dream: profile.dreamMaterial(w.ws, {}), impression: profile.readImpression(w.ws) }
  observe('metadata-not-in-prompts', w, { views })
  for (const [name, text] of Object.entries(views)) {
    assert.ok(text.includes(note), name + ' keeps the user-facing observation')
    assert.ok(!text.includes(source.MARK), name + ' omits the hidden source metadata')
    assert.ok(!text.includes(w.ws), name + ' omits the internal workspace')
  }
})
