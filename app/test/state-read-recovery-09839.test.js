'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module')
const root = path.resolve(process.env.READ_RECOVERY_ROOT || path.join(__dirname, '..'))
if (process.env.READ_RECOVERY_VARIANT) {
  const variant = path.resolve(process.env.READ_RECOVERY_VARIANT), original = Module._extensions['.js']
  const sources = new Set(['needs.js', 'self.js', 'inner.js'].map(name => path.join(root, 'src/main/companion', name)))
  Module._extensions['.js'] = function (mod, filename) {
    if (sources.has(filename)) return mod._compile(fs.readFileSync(path.join(variant, path.basename(filename)), 'utf8'), filename)
    return original(mod, filename)
  }
}
const needs = require(path.join(root, 'src/main/companion/needs'))
const self = require(path.join(root, 'src/main/companion/self'))
const inner = require(path.join(root, 'src/main/companion/inner'))
const canonical = p => { const abs = path.resolve(String(p)); return process.platform === 'win32' ? abs.toLowerCase() : abs }
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-read-recovery-'))
const cleanup = ws => fs.rmSync(ws, { recursive: true, force: true })
const needsFile = ws => path.join(ws, 'needs-state.json')
const stateFile = ws => path.join(ws, 'self/state.json')
const base = { t: 1000000, curiosity: 70, share: 95, boredom: 50, deflated: 0 }
function withReadDenied (file, fn) {
  const read = fs.readFileSync
  fs.readFileSync = function (target, ...args) {
    if (canonical(target) === canonical(file)) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' })
    return read.call(fs, target, ...args)
  }
  try { return fn() } finally { fs.readFileSync = read }
}
function withWriteDenied (file, fn) {
  const write = fs.writeFileSync, rename = fs.renameSync
  fs.writeFileSync = function (target, ...args) {
    if (canonical(target) === canonical(file)) throw Object.assign(new Error('fixture direct write denied'), { code: 'EACCES' })
    return write.call(fs, target, ...args)
  }
  fs.renameSync = function (from, to) {
    if (canonical(to) === canonical(file)) throw Object.assign(new Error('fixture rename denied'), { code: 'EACCES' })
    return rename.call(fs, from, to)
  }
  try { return fn() } finally { fs.writeFileSync = write; fs.renameSync = rename }
}
function seedHush (ws, until = 0) {
  self.patchState(ws, { moodAt: Date.now(), silenceMigratedAt: Date.now(), hushUntil: until })
  inner.setContext({ wsDir: ws, roleId: 'read-recovery-role', feedback: 'off', log: () => {}, llmCfg: null })
}
function clearInner () { inner.setContext({ wsDir: '', roleId: '', feedback: 'on' }) }

test('needs ordinary state rereads after a transient initial read failure, without gaining on a default or requiring reset', () => {
  const ws = temp()
  try {
    needs.saveState(ws, base)
    const raw = fs.readFileSync(needsFile(ws), 'utf8'), n = needs.create({ wsDir: () => ws, now: () => 1000000 })
    withReadDenied(needsFile(ws), () => {
      for (let i = 0; i < 3; i++) {
        const failed = n.state({ hasTopics: true, hadExperience: true })
        assert.equal(failed.committed, false)
        assert.equal(failed.commitReceipt.reason, 'read-failed')
        assert.equal(failed.share, 10)
        assert.equal(failed.t, 1000000)
      }
    })
    assert.equal(fs.readFileSync(needsFile(ws), 'utf8'), raw)
    const recovered = n.state()
    assert.equal(recovered.share, 95)
    assert.equal(recovered.curiosity, 70)
    assert.equal(recovered.committed, true)
    assert.equal(fs.readFileSync(needsFile(ws), 'utf8'), raw, 'recovery must not save the fallback10 over actual95')
  } finally { cleanup(ws) }
})

test('needs retry recovers actual disk state and does not replay a discharge that was refused before a source was read', () => {
  const ws = temp()
  try {
    needs.saveState(ws, base)
    const n = needs.create({ wsDir: () => ws, now: () => 1000000 })
    const failed = withReadDenied(needsFile(ws), () => n.discharge('chat'))
    assert.equal(failed.operationApplied, false)
    const recovered = n.retry()
    assert.equal(recovered.committed, true)
    assert.equal(recovered.share, 95)
    assert.equal(recovered.boredom, 50)
  } finally { cleanup(ws) }
})

for (const raw of ['{broken', '{"t":1000000,"curiosity":"bad","share":95,"boredom":50}']) {
  test('read recovery never promotes invalid ledger bytes into a default candidate: ' + raw.slice(0, 16), () => {
    const ws = temp()
    try {
      fs.writeFileSync(needsFile(ws), raw)
      const n = needs.create({ wsDir: () => ws, now: () => 1000000 })
      withReadDenied(needsFile(ws), () => n.state())
      const failed = n.state({ hasTopics: true, hadExperience: true })
      assert.equal(failed.commitReceipt.reason, 'invalid-ledger')
      assert.equal(failed.committed, false)
      assert.equal(n.retry().committed, false)
      assert.equal(fs.readFileSync(needsFile(ws), 'utf8'), raw)
    } finally { cleanup(ws) }
  })
}

test('needs does not reload a valid pending interaction over itself when later persistence reads fail', () => {
  const ws = temp()
  try {
    needs.saveState(ws, base)
    const n = needs.create({ wsDir: () => ws, now: () => 1000000 })
    const failed = withWriteDenied(needsFile(ws), () => n.discharge('chat'))
    assert.equal(failed.share, 10)
    assert.equal(failed.pending, true)
    const denied = withReadDenied(needsFile(ws), () => n.retry())
    assert.equal(denied.share, 10)
    assert.equal(denied.pending, true)
    const recovered = n.retry()
    assert.equal(recovered.committed, true)
    assert.equal(recovered.share, 10)
    assert.equal(recovered.boredom, 35, 'one discharge only')
  } finally { cleanup(ws) }
})

test('an externally repaired invalid needs ledger becomes available without reset and is read before any write', () => {
  const ws = temp()
  try {
    fs.writeFileSync(needsFile(ws), '{broken')
    const n = needs.create({ wsDir: () => ws, now: () => 1000000 })
    assert.equal(n.state().commitReceipt.reason, 'invalid-ledger')
    const repaired = JSON.stringify(base)
    fs.writeFileSync(needsFile(ws), repaired)
    const recovered = n.retry()
    assert.equal(recovered.share, 95)
    assert.equal(recovered.committed, true)
    assert.equal(fs.readFileSync(needsFile(ws), 'utf8'), JSON.stringify(base), 'retry is unchanged and retains repaired bytes')
  } finally { cleanup(ws) }
})

test('needs recovered read remains bound to its workspace and revision conflicts still refuse overwrite', () => {
  const a = temp(), b = temp()
  try {
    needs.saveState(a, base); needs.saveState(b, { ...base, share: 65 })
    let current = a
    const n = needs.create({ wsDir: () => current, now: () => 1000000 })
    withReadDenied(needsFile(a), () => n.state())
    current = b; assert.equal(n.state().share, 65)
    current = a; assert.equal(n.state().share, 95)
    needs.saveState(a, { ...base, share: 45 })
    assert.equal(n.discharge('chat').commitReceipt.reason, 'ledger-changed')
    assert.equal(n.retry().committed, false)
    assert.equal(JSON.parse(fs.readFileSync(needsFile(a))).share, 45)
    assert.equal(JSON.parse(fs.readFileSync(needsFile(b))).share, 65)
  } finally { cleanup(a); cleanup(b) }
})

test('self explicit read receipt exposes unavailable state while compatible getState still returns the existing shape', () => {
  const ws = temp()
  try {
    seedHush(ws)
    const receipt = withReadDenied(stateFile(ws), () => self.getStateReceipt
      ? self.getStateReceipt(ws) : { ok: true, state: self.getState(ws) })
    assert.equal(receipt.ok, false)
    assert.equal(receipt.error, 'state-read-failed')
    assert.equal(typeof self.getState(ws).hushUntil, 'number')
  } finally { clearInner(); cleanup(ws) }
})

test('a previously observed persisted hush remains active through a later read failure and expires normally', () => {
  const ws = temp(), until = Date.now() + 300000
  try {
    seedHush(ws, until)
    assert.equal(inner.hushAllows('narration'), false)
    withReadDenied(stateFile(ws), () => {
      assert.equal(inner.hushAllows('narration'), false)
      assert.equal(inner.hushAllows('alarm'), true)
      assert.equal(inner.hushActive(until + 1), false)
    })
  } finally { clearInner(); cleanup(ws) }
})

test('a successfully committed hush is remembered immediately even if its next read fails', () => {
  const ws = temp()
  try {
    seedHush(ws)
    const receipt = inner.requestHushReceipt(5)
    assert.equal(receipt.committed, true)
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), false))
  } finally { clearInner(); cleanup(ws) }
})

test('healthy external hush cancellation replaces the observed fallback instead of keeping an obsolete boundary', () => {
  const ws = temp()
  try {
    seedHush(ws)
    inner.requestHushReceipt(5)
    self.patchState(ws, { hushUntil: 0 })
    assert.equal(inner.hushAllows('narration'), true)
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), true))
  } finally { clearInner(); cleanup(ws) }
})

test('cancel during a read/write failure cannot resurrect a known prior persisted hush on a later healthy read', () => {
  const ws = temp()
  try {
    seedHush(ws)
    const active = inner.requestHushReceipt(5)
    const cancelled = withReadDenied(stateFile(ws), () => withWriteDenied(stateFile(ws), () => inner.requestHushReceipt(0, { cancel: true })))
    assert.equal(cancelled.committed, false)
    assert.equal(inner.hushAllows('narration'), true, 'current-session cancel outranks unchanged old disk boundary')
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), true))
    assert.equal(inner.hushActive(active.until + 1), false)
  } finally { clearInner(); cleanup(ws) }
})

test('failed-write hush overrides remain in effect across read failure, and failed cancel removes that exact pending boundary', () => {
  const ws = temp()
  try {
    seedHush(ws)
    const active = withWriteDenied(stateFile(ws), () => inner.requestHushReceipt(5))
    assert.equal(active.committed, false)
    assert.equal(inner.hushAllows('narration'), false)
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), false))
    const cancelled = withReadDenied(stateFile(ws), () => inner.requestHushReceipt(0, { cancel: true }))
    assert.equal(cancelled.committed, false)
    assert.equal(inner.hushAllows('narration'), true)
  } finally { clearInner(); cleanup(ws) }
})

test('observed fallback isolates roles and normalizes equivalent Windows workspace paths', () => {
  const ws = temp(), other = temp()
  try {
    seedHush(ws); seedHush(other)
    inner.setContext({ wsDir: ws, roleId: 'role-a' })
    inner.requestHushReceipt(5)
    inner.setContext({ wsDir: other, roleId: 'role-b' })
    withReadDenied(stateFile(other), () => assert.equal(inner.hushAllows('narration'), true))
    inner.setContext({ wsDir: ws, roleId: 'role-b' })
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), true))
    const equivalent = process.platform === 'win32' ? ws.toUpperCase() : path.join(ws, '.')
    inner.setContext({ wsDir: equivalent, roleId: 'role-a' })
    withReadDenied(stateFile(ws), () => assert.equal(inner.hushAllows('narration'), false))
  } finally { clearInner(); cleanup(ws); cleanup(other) }
})
