'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
if (process.env.SELF_DURABILITY_BEFORE) {
  const before = path.resolve(process.env.SELF_DURABILITY_BEFORE)
  const original = Module._extensions['.js']
  Module._extensions['.js'] = function (mod, filename) {
    if (filename.endsWith(path.join('src', 'main', 'companion', 'self.js')) || filename.endsWith(path.join('src', 'main', 'companion', 'inner.js'))) {
      return mod._compile(fs.readFileSync(path.join(before, path.basename(filename)), 'utf8'), filename)
    }
    return original(mod, filename)
  }
}
const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const patchReceipt = (ws, patch) => self.patchStateReceipt ? self.patchStateReceipt(ws, patch)
  : { ok: true, committed: true, state: self.patchState(ws, patch) }
const hushReceipt = (minutes, options) => inner.requestHushReceipt ? inner.requestHushReceipt(minutes, options)
  : { ok: true, committed: true, until: inner.requestHush(minutes) }

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-self-09838-'))
const stateFile = ws => path.join(ws, 'self', 'state.json')
function seed (ws, patch = {}) {
  return self.patchState(ws, { moodAt: Date.now(), silenceMigratedAt: Date.now(), ...patch })
}
const withRenameFailure = (file, fn) => {
  const original = fs.renameSync
  const originalWrite = fs.writeFileSync
  let calls = 0
  // The same logical state-save fault also exercises the old direct-write
  // implementation in red runs without modifying a production source file.
  fs.writeFileSync = (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(file) && calls++ === 0) throw Object.assign(new Error('EACCES fixture'), { code: 'EACCES' })
    return originalWrite(target, ...args)
  }
  fs.renameSync = (from, to) => {
    if (path.resolve(to) === path.resolve(file) && calls++ === 0) throw Object.assign(new Error('EACCES fixture'), { code: 'EACCES' })
    return original(from, to)
  }
  try { return fn() } finally { fs.renameSync = original; fs.writeFileSync = originalWrite }
}

test('state receipt refuses atomic replacement failure and preserves the previous durable state', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2, quiet: 0.4 })
    const file = stateFile(ws), before = fs.readFileSync(file, 'utf8')
    const failed = withRenameFailure(file, () => patchReceipt(ws, { mood: 0.5, quiet: 0 }))
    assert.equal(failed.ok, false)
    assert.equal(failed.committed, false)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(self.getState(ws).mood < 0.3, true)
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(x => x.endsWith('.tmp')), [])
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('invalid state is not treated as empty and cannot be overwritten by reset', () => {
  const ws = temp()
  try {
    self.ensure(ws)
    const file = stateFile(ws)
    fs.writeFileSync(file, '{broken')
    const before = fs.readFileSync(file, 'utf8')
    const result = self.resetState(ws)
    assert.equal(result.ok, false)
    assert.equal(result.committed, false)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('wrong known field types, array roots and read errors refuse state writes without replacing bytes', () => {
  const ws = temp()
  try {
    self.ensure(ws)
    const file = stateFile(ws)
    for (const raw of ['[]', '{"mood":"bad"}', '{"touchLog":{}}']) {
      fs.writeFileSync(file, raw)
      assert.equal(self.resetState(ws).ok, false)
      assert.equal(fs.readFileSync(file, 'utf8'), raw)
    }
    seed(ws, { mood: 0.2 }) // still refuses invalid old state
    fs.writeFileSync(file, JSON.stringify({ mood: 0.2, moodAt: Date.now() }))
    const raw = fs.readFileSync(file, 'utf8'), original = fs.readFileSync
    fs.readFileSync = (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(file)) throw Object.assign(new Error('read fixture'), { code: 'EACCES' })
      return original(target, ...args)
    }
    try { assert.equal(self.resetState(ws).ok, false) } finally { fs.readFileSync = original }
    assert.equal(fs.readFileSync(file, 'utf8'), raw)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('partial temporary writes leave the old main file and no false snapshot; retry applies exactly once', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2 })
    const file = stateFile(ws), raw = fs.readFileSync(file, 'utf8'), history = self.stateHistory(ws).length
    const original = fs.writeFileSync
    fs.writeFileSync = (target, data, ...args) => {
      if (String(target).startsWith(file + '.') && String(target).endsWith('.tmp')) {
        original(target, String(data).slice(0, 8), ...args)
        throw Object.assign(new Error('partial fixture'), { code: 'EACCES' })
      }
      return original(target, data, ...args)
    }
    let failed
    try { failed = self.resetState(ws) } finally { fs.writeFileSync = original }
    assert.equal(failed.ok, false)
    assert.equal(fs.readFileSync(file, 'utf8'), raw)
    assert.equal(self.stateHistory(ws).length, history)
    assert.equal(fs.readdirSync(path.dirname(file)).some(x => x.endsWith('.tmp')), false)
    const done = self.resetState(ws)
    assert.equal(done.ok, true)
    assert.equal(done.committed, true)
    assert.equal(self.stateHistory(ws).length, history + 1)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('snapshot failure is separate from a committed state; retry does not reapply or claim an unchanged snapshot failed', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2 })
    const original = fs.appendFileSync
    fs.appendFileSync = (target, ...args) => {
      if (String(target).endsWith('state.log.jsonl')) throw Object.assign(new Error('log fixture'), { code: 'EACCES' })
      return original(target, ...args)
    }
    let result
    try { result = self.resetState(ws) } finally { fs.appendFileSync = original }
    assert.equal(result.ok, true)
    assert.equal(result.committed, true)
    assert.equal(result.snapshotCommitted, false)
    assert.equal(result.snapshotError, 'EACCES')
    assert.equal(self.getState(ws).mood, 0.5)
    const retry = self.resetState(ws)
    assert.equal(retry.snapshotCommitted, true)
    const same = self.resetState(ws)
    assert.equal(same.snapshotCommitted, true)
    assert.equal(same.snapshotWrote, false)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('hush receipt gates this workspace immediately when persistence fails and expires without leaking to another role', () => {
  const a = temp(), b = temp()
  try {
    seed(a, { hushUntil: 0 }); seed(b, { hushUntil: 0 })
    const file = stateFile(a)
    inner.setContext({ wsDir: a, log: () => {}, llmCfg: null })
    const failed = withRenameFailure(file, () => hushReceipt(5))
    assert.equal(failed.ok, false)
    assert.equal(failed.transient, true)
    assert.equal(inner.hushActive(), true)
    assert.equal(inner.hushAllows('narration'), false)
    inner.setContext({ wsDir: b })
    assert.equal(inner.hushActive(), false)
    inner.setContext({ wsDir: a })
    assert.equal(inner.hushActive(), true, 'failed persistence must retain the explicit hush on same-process re-entry')
    assert.equal(inner.hushActive(failed.until + 1), false, 'the fallback expires at the requested time')
  } finally {
    inner.setContext({ wsDir: '' })
    fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true })
  }
})

test('reset feedback reports a failed commit and cannot write a false snapshot', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2, quiet: 0.4, cold: 0.3 })
    const file = stateFile(ws), before = fs.readFileSync(file, 'utf8')
    inner.setContext({ wsDir: ws, log: () => {}, llmCfg: null })
    const result = withRenameFailure(file, () => inner.resetFeedback())
    assert.equal(result.ok, false)
    assert.equal(result.committed, false)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(self.getState(ws).mood < 0.3, true)
    assert.equal(self.stateHistory(ws, 1)[0].mood < 0.3, true)
  } finally {
    inner.setContext({ wsDir: '' })
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('failed hush survives same-role re-entry, stays isolated by role and can be cancelled even if disk remains unwritable', () => {
  const ws = temp(), other = temp()
  try {
    seed(ws); seed(other)
    inner.setContext({ wsDir: ws, roleId: 'a', feedback: 'off', log: () => {}, llmCfg: null })
    const failed = withRenameFailure(stateFile(ws), () => hushReceipt(5))
    assert.equal(inner.hushAllows('narration'), false)
    assert.equal(inner.hushAllows('alarm'), true)
    inner.setContext({ wsDir: ws, roleId: 'b' })
    assert.equal(inner.hushAllows('narration'), true, 'same workspace with different role cannot inherit fallback')
    inner.setContext({ wsDir: other, roleId: 'b' })
    assert.equal(inner.hushAllows('narration'), true)
    inner.setContext({ wsDir: ws, roleId: 'a' })
    assert.equal(inner.hushAllows('narration'), false)
    const cancelled = withRenameFailure(stateFile(ws), () => hushReceipt(0, { cancel: true }))
    assert.equal(cancelled.ok, false)
    assert.equal(inner.hushAllows('narration'), true)
    assert.equal(inner.hushActive(failed.until + 1), false)
  } finally {
    inner.setContext({ wsDir: '', roleId: '' })
    fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true })
  }
})

test('explicit hush is honored when optional emotional feedback is off', () => {
  const ws = temp()
  try {
    seed(ws)
    inner.setContext({ wsDir: ws, roleId: 'feedback-off', feedback: 'off', log: () => {}, llmCfg: null })
    inner.noteUser('安静一点，我在开会。')
    assert.equal(inner.hushAllows('narration'), false)
    assert.equal(self.getState(ws).displeasure, 0)
  } finally {
    inner.setContext({ wsDir: '', roleId: '', feedback: 'on' })
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('identical hush messages are not deduplicated across roles', () => {
  const a = temp(), b = temp()
  try {
    seed(a); seed(b)
    inner.setContext({ wsDir: a, roleId: 'same-message-a', feedback: 'off', log: () => {}, llmCfg: null })
    inner.noteUser('安静一点，我现在在开会。')
    assert.equal(inner.hushAllows('narration'), false)
    inner.setContext({ wsDir: b, roleId: 'same-message-b' })
    inner.noteUser('安静一点，我现在在开会。')
    assert.equal(inner.hushAllows('narration'), false)
  } finally {
    inner.setContext({ wsDir: '', roleId: '', feedback: 'on' })
    fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true })
  }
})

test('persisted hush survives a new process; failed transient hush does not claim restart durability', () => {
  const { execFileSync } = require('node:child_process')
  const a = temp(), b = temp()
  const moduleFile = path.resolve(__dirname, '../src/main/companion/inner.js')
  function childHush (ws, roleId) {
    const script = `const i=require(${JSON.stringify(moduleFile)});i.setContext({wsDir:${JSON.stringify(ws)},roleId:${JSON.stringify(roleId)},log:()=>{},llmCfg:null});process.stdout.write(JSON.stringify({active:i.hushActive(),allowed:i.hushAllows('narration')}));`
    return JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }))
  }
  try {
    seed(a); seed(b)
    inner.setContext({ wsDir: a, roleId: 'restart-a', log: () => {}, llmCfg: null })
    const normal = hushReceipt(5)
    assert.equal(normal.committed, true)
    assert.deepEqual(childHush(a, 'restart-a'), { active: true, allowed: false })
    inner.setContext({ wsDir: b, roleId: 'restart-b' })
    const failed = withRenameFailure(stateFile(b), () => hushReceipt(5))
    assert.equal(failed.committed, false)
    assert.equal(inner.hushAllows('narration'), false)
    assert.deepEqual(childHush(b, 'restart-b'), { active: false, allowed: true })
  } finally {
    inner.setContext({ wsDir: '', roleId: '' })
    fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true })
  }
})

test('state writes reject reentrant changed source and no-workspace APIs stay nonthrowing', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2 })
    const file = stateFile(ws), original = fs.writeFileSync
    let changed = false
    fs.writeFileSync = (target, data, ...args) => {
      const result = original(target, data, ...args)
      if (!changed && String(target).startsWith(file + '.') && String(target).endsWith('.tmp')) {
        changed = true
        original(file, JSON.stringify({ mood: 0.8, moodAt: Date.now(), hushUntil: 0 }))
      }
      return result
    }
    let result
    try { result = self.resetState(ws) } finally { fs.writeFileSync = original }
    assert.equal(result.ok, false)
    assert.equal(result.error, 'state-changed')
    assert.equal(JSON.parse(fs.readFileSync(file)).mood, 0.8)
    assert.equal(self.resetState(undefined).ok, false)
    assert.equal(self.rollbackState(undefined, 0).ok, false)
    assert.equal(self.getState(undefined).mood, 0.5)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

test('ordinary patches retain elapsed mood recovery and never persist unreadable known types', () => {
  const ws = temp()
  try {
    seed(ws, { mood: 0.2, moodAt: Date.now() - 3600e3 })
    const receipt = patchReceipt(ws, { quiet: 0.4, hushUntil: Infinity, touchLog: {} })
    assert.equal(receipt.ok, true)
    assert.equal(receipt.state.mood > 0.21, true)
    assert.equal(receipt.state.hushUntil, 0)
    assert.deepEqual(receipt.state.touchLog, [])
    assert.equal(self.resetState(ws).ok, true, 'committed state remains readable to the next update')
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})
