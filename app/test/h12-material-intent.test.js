'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const activity = require('../src/main/companion/activity')
const picker = require('../src/main/companion/activityPick')
const stageRunner = require('../src/main/companion/stageRunner')
const { createGoals } = require('../src/main/companion/goals')

const T = Date.parse('2026-12-13T12:00:00+08:00')
const V1 = '合成材料甲：按主题归置与按时间归置的区别。'
const V2 = '合成材料甲第二版：主题索引和时间顺序能够共存。'

function world(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h12-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let clock = T, role = 'A', busy = false, cfg = { stageOn: true, stageVoiceOn: false }
  const workspaces = { A: path.join(root, 'A'), B: path.join(root, 'B') }
  for (const ws of Object.values(workspaces)) fs.mkdirSync(path.join(ws, 'her-space'), { recursive: true })
  let spaceName = 'her-space'
  const ws = () => workspaces[role], space = () => path.join(ws(), spaceName)
  const calls = { preview: [], model: 0, speech: 0, fetch: 0 }
  let hook = () => {}, fileHook = () => {}
  const tastes = options.tastes || [{ what: '读文件', polarity: 'like', reason: '合成偏好：喜欢比较笔记的归置方式' }]
  let runner
  function boot() {
    runner = stageRunner.create({
      cfgGet: () => cfg, now: () => clock, monotonicNow: () => clock,
      rand: () => 0.99, roleId: () => role, wsDir: ws, spaceDir: space,
      tastes: () => tastes,
      goals: () => createGoals({ wsDir: ws(), now: () => clock }),
      stage: { start() {}, done() {}, scene() {}, thinking() {}, line() {}, appendText() {},
        fileView(v) { calls.preview.push(v); fileHook(v) } },
      llm: null, llmCfg: () => null,
      say: async () => { calls.speech++; return null },
      fetchImpl: async () => { calls.fetch++; throw Error('external-forbidden') },
      sleep: async () => { hook(); clock += 1 },
      userBusy: () => busy,
      workGate: () => busy ? { ok: false, why: 'user-talking' } : { ok: true },
      activity: options.activity || activity,
      spark: { claim: () => busy ? { ok: false, why: 'busy' } : { ok: true }, release() {}, readGates: () => ({}) }
    })
    return runner
  }
  function write(relative, body, mtime = clock) {
    const file = path.join(space(), relative)
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body)
    fs.utimesSync(file, new Date(mtime), new Date(mtime))
    return file
  }
  boot()
  return { root, ws, space, calls, write, boot, runner: () => runner, now: () => clock,
    advance(ms) { clock += ms }, role(value) { role = value }, busy(value) { busy = value },
    changeSpace() { spaceName = 'other-space' },
    hook(value) { hook = value }, fileHook(value) { fileHook = value },
    current: () => activity.current(ws()), history: () => activity.recent({ dir: ws(), limit: 120 }) }
}

test('H12 S01/S03: no user command → source intent → exact real excerpt → persisted result → revision-driven next choice', async t => {
  const w = world(t); w.write('a.md', V1)
  await w.runner().runSession()
  const first = w.current()
  assert.equal(first.goal.type, 'material-reading')
  assert.equal(first.goal.expected, 'read-source-excerpt')
  assert.equal(first.goal.motivation.source, 'own-preference')
  assert.equal(first.goal.source.relative, 'a.md')
  assert.equal(first.goal.outcome.status, 'read')
  assert.equal(first.goal.outcome.readChars, V1.length)
  assert.equal(first.status, 'done'); assert.equal(first.depth, 'skimmed')
  assert.equal(w.calls.preview[0].body, V1)
  assert.match(first.progress.text, /开头摘录/)
  const hash = first.goal.source.sha256
  w.boot(); await w.runner().runSession()
  assert.equal(w.calls.preview.length, 1, 'same revision is not read again even with a fresh runner')
  w.advance(1000); w.write('a.md', V2)
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 2)
  assert.equal(w.calls.preview[1].body, V2)
  assert.notEqual(w.current().goal.source.sha256, hash)
  assert.equal(w.calls.model + w.calls.speech + w.calls.fetch, 0)
})

test('H12 paired boundary: images, empty/nontext/oversize/future sources do not become reading intentions', async t => {
  const w = world(t)
  w.write('cover.png', 'png'); w.write('empty.md', '')
  w.write('binary.txt', '\0bad'); w.write('too-large.md', 'x'.repeat(256 * 1024 + 1))
  w.write('future.md', V1, T + 86400000)
  await w.runner().runSession()
  assert.notEqual(w.current()?.goal?.type, 'material-reading')
  assert.equal(w.calls.preview.length + w.calls.model + w.calls.speech + w.calls.fetch, 0)
})

test('H12 own interest changes actual chosen source under identical material/environment', async t => {
  const a = world(t, { tastes: [{ what: '主题归置', polarity: 'like', reason: '合成重复投入' }] })
  a.write('主题归置.md', V1, T - 60000); a.write('时间归置.md', V2, T)
  await a.runner().runSession()
  const b = world(t, { tastes: [{ what: '时间归置', polarity: 'like', reason: '合成重复投入' }] })
  b.write('主题归置.md', V1, T - 60000); b.write('时间归置.md', V2, T)
  await b.runner().runSession()
  assert.equal(a.current().goal.source.relative, '主题归置.md')
  assert.equal(b.current().goal.source.relative, '时间归置.md')
})

test('H12 a real active goal changes the chosen source and its closure removes that priority', async t => {
  for (const active of [true, false]) {
    const w = world(t, { tastes: [] })
    w.write('主题索引.md', V1, T - 60000); w.write('时间归置.md', V2)
    const goals = createGoals({ wsDir: w.ws(), now: w.now })
    const { goal } = goals.add({ title: '主题索引' })
    if (!active) assert.ok(goals.close({ id: goal.id }).ok)
    await w.runner().runSession()
    assert.equal(w.current().status, 'done')
    assert.equal(w.current().goal.source.relative, active ? '主题索引.md' : '时间归置.md')
    assert.equal(w.calls.preview[0].body, active ? V1 : V2)
    assert.equal(w.current().goal.motivation.goalId, active ? goal.id : undefined)
  }
})

test('H12 a linked works directory cannot be enumerated or used as a material source', async t => {
  const w = world(t)
  const other = path.join(w.root, 'outside'), link = path.join(w.space(), '莱莎的作品')
  fs.mkdirSync(other)
  const file = path.join(other, 'outside.md')
  fs.writeFileSync(file, V1); fs.utimesSync(file, new Date(T), new Date(T))
  fs.symlinkSync(other, link, process.platform === 'win32' ? 'junction' : 'dir')
  const enumerated = []
  const original = fs.readdirSync
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === link || dir === other) enumerated.push(dir)
      return original(dir, ...args)
    }
    await w.runner().runSession()
  } finally { fs.readdirSync = original }
  assert.deepEqual(enumerated, [])
  assert.notEqual(w.current()?.goal?.type, 'material-reading')
  assert.equal(w.calls.preview.length, 0)
})

test('H12 a nonempty file whose first 600 characters are blank never certifies a blank preview', async t => {
  const w = world(t); w.write('a.md', ' '.repeat(620) + V1)
  await w.runner().runSession()
  if (!w.calls.preview.length) {
    assert.notEqual(w.current()?.goal?.outcome?.status, 'read')
    return
  }
  const { body } = w.calls.preview[0]
  assert.equal(body.trim(), V1)
  assert.ok(body.length <= 600)
  assert.equal(w.current().goal.outcome.readChars, body.length)
})

test('H12 source changed after choice fails once, waits without overwriting checkpoint, then changed revision gets a fresh exact intent', async t => {
  const w = world(t); w.write('a.md', V1)
  let mutated = false
  w.hook(() => { if (!mutated) { mutated = true; w.write('a.md', V2) } })
  await w.runner().runSession()
  const failed = w.current()
  assert.equal(failed.status, 'paused'); assert.equal(failed.goal.outcome.status, 'blocked')
  assert.equal(w.calls.preview.length, 0)
  w.hook(() => {})
  await w.runner().runSession()
  assert.notEqual(w.current().activityId, failed.activityId)
  assert.equal(w.current().status, 'done')
  assert.equal(w.calls.preview[0].body, V2)
})

test('H12 unavailable source keeps original intent and no repeated preview/request, restored source uses one delayed retry', async t => {
  const w = world(t); const file = w.write('a.md', V1)
  let removed = false
  w.hook(() => { if (!removed) { removed = true; fs.unlinkSync(file) } })
  await w.runner().runSession()
  const first = w.current(); assert.equal(first.goal.outcome.attempts, 1)
  w.hook(() => {}); await w.runner().runSession()
  assert.equal(w.current().activityId, first.activityId); assert.equal(w.calls.preview.length, 0)
  w.write('a.md', V1); await w.runner().runSession()
  assert.equal(w.current().status, 'paused', 'same source waits for its bounded delayed retry')
  w.advance(picker.MATERIAL_RETRY_MS + 1); await w.runner().runSession()
  assert.equal(w.current().status, 'done'); assert.equal(w.calls.preview.length, 1)
})

test('H12 a real excerpt result persists across interruption/rebuild; no replay after restart', async t => {
  const w = world(t); w.write('a.md', V1)
  let seen = false
  w.hook(() => { if (!seen && w.calls.preview.length) { seen = true; w.busy(true); w.runner().invalidate('user-talking') } })
  await w.runner().runSession()
  const p = w.current(); assert.equal(p.status, 'paused'); assert.equal(p.goal.outcome.status, 'read')
  fs.unlinkSync(activity.currentFile(w.ws())); activity.rebuildFromLedger(w.ws())
  assert.equal(w.current().goal.outcome.status, 'read')
  w.busy(false); w.hook(() => {}); w.boot(); await w.runner().runSession()
  assert.equal(w.calls.preview.length, 1)
})

test('H12 user request and A→B→A invalidation cannot commit late source results', async t => {
  const w = world(t); w.write('a.md', V1)
  let switched = false
  w.hook(() => { if (!switched) { switched = true; w.role('B'); w.runner().invalidate('role-switch'); w.role('A'); w.runner().invalidate('role-switch') } })
  await w.runner().runSession()
  assert.equal(w.current().status, 'paused'); assert.notEqual(w.current().goal.outcome.status, 'read')
  assert.equal(w.calls.preview.length, 0)
  w.hook(() => {}); w.busy(true); await w.runner().runSession()
  assert.equal(w.calls.preview.length, 0)
  w.busy(false); w.boot(); await w.runner().runSession()
  assert.equal(w.current().status, 'done')
})

test('H12 owner rejects prose-only done/read with absent evidence; terminal/paused results cannot revive', t => {
  const w = world(t); w.write('a.md', V1)
  const source = { space: w.space(), relative: 'a.md', sha256: 'a'.repeat(64), bytes: 1, mtime: T }
  const p = activity.begin({ dir: w.ws(), now: T, kind: 'files', roleId: 'A', goal: {
    type: 'material-reading', version: 1, expected: 'read-source-excerpt', source, outcome: { status: 'pending' } } })
  assert.equal(activity.finish(p.activityId, { dir: w.ws(), now: T, status: 'done', text: '我读完了' }), null)
  assert.equal(activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T, status: 'read', sourceSha256: source.sha256, readChars: 0 }), null)
  activity.pause(p.activityId, { dir: w.ws(), now: T, why: 'user-talking' })
  assert.equal(activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T, status: 'read', sourceSha256: source.sha256, readChars: 1 }), null)
})

test('H12 material source/result matching includes space, and blocked attempts survive original ledger replacement', () => {
  const source = { space: 'scope-A', relative: 'a.md', sha256: 'a'.repeat(64), bytes: 5, mtime: T }
  const blocked = { status: 'paused', kind: 'files', updatedAt: T, goal: { type: 'material-reading', version: 1, source,
    outcome: { status: 'blocked', attempts: 2, at: T, retryAt: T + picker.MATERIAL_RETRY_MS } } }
  const base = { now: T + picker.MATERIAL_RETRY_MS + 1, history: [blocked], tastes: [], rand: () => 0.99, materials: [source] }
  assert.equal(picker.materialChoice(base, base.now).empty, true)
  assert.equal(picker.materialChoice({ ...base, materials: [{ ...source, space: 'scope-B' }] }, base.now).why, 'material-intent')
  assert.equal(picker.materialChoice({ ...base, materials: [{ ...source, sha256: 'b'.repeat(64) }] }, base.now).why, 'material-intent')
})

test('H12 existing scheduler tick, without input, executes only when its existing delay/gates allow', async t => {
  const w = world(t); w.write('a.md', V1)
  w.runner().tick(); assert.equal(w.current(), null)
  w.advance(5 * 60000); w.busy(true); w.runner().tick(); assert.equal(w.current(), null)
  w.busy(false); w.runner().tick()
  for (let i = 0; i < 40 && w.runner().status().running; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(w.current().status, 'done'); assert.equal(w.calls.preview.length, 1)
})

test('H12 result persistence failure never publishes completion or manufactures read success', async t => {
  const failing = { ...activity, noteMaterialResult: () => null }
  const w = world(t, { activity: failing }); w.write('a.md', V1)
  await w.runner().runSession()
  assert.equal(w.current().status, 'paused')
  assert.equal(w.current().pauseWhy, 'material-result-save-failed')
  assert.notEqual(w.current().goal.outcome.status, 'read')
})

test('H12 source changed while preview renders cannot commit the stale excerpt as completion', async t => {
  const w = world(t); w.write('a.md', V1)
  w.fileHook(() => w.write('a.md', V2))
  await w.runner().runSession()
  assert.equal(w.current().status, 'paused'); assert.equal(w.current().goal.outcome.status, 'blocked')
  assert.equal(w.current().goal.outcome.reason, 'source-revision-changed')
})

test('H12 deletion during preview consumes one attempt per run, survives restart, and only a revision renews the budget', async t => {
  const w = world(t), file = w.write('a.md', V1)
  w.fileHook(() => fs.unlinkSync(file))
  await w.runner().runSession()
  const first = w.current()
  assert.equal(first.status, 'paused')
  assert.equal(first.pauseWhy, 'source-unavailable')
  assert.equal(first.goal.outcome.status, 'blocked')
  assert.equal(first.goal.outcome.attempts, 1)
  w.write('a.md', V1)
  w.advance(picker.MATERIAL_RETRY_MS - 1)
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 1, 'restoring identical bytes is not a new revision')
  w.advance(2)
  await w.runner().runSession()
  const second = w.current()
  assert.equal(w.calls.preview.length, 2)
  assert.equal(second.activityId, first.activityId)
  assert.equal(second.goal.outcome.status, 'blocked')
  assert.equal(second.goal.outcome.attempts, 2)
  w.fileHook(() => {}); w.write('a.md', V1)
  w.advance(picker.MATERIAL_RETRY_MS + 1); w.boot()
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 2, 'restarting must not reset the exhausted retry budget')
  w.write('a.md', V2)
  await w.runner().runSession()
  assert.equal(w.current().status, 'done')
  assert.notEqual(w.current().activityId, first.activityId)
  assert.deepEqual(w.calls.preview.map(v => v.body), [V1, V1, V2])
})

for (const failures of [[1], [2], [1, 2]]) test('H12 journaled attempts survive failed current projection ' + failures.join(' and '), async t => {
  const w = world(t), file = w.write('a.md', V1)
  const current = activity.currentFile(w.ws())
  const rename = fs.renameSync, failed = []
  const receipts = () => w.history().filter(r => r.op === 'material-result').map(r => r.goal.outcome.attempts)
  w.fileHook(() => fs.unlinkSync(file))
  // Fail just the atomic replacement after the journal append. Allow the
  // ordinary pause to persist, even if it carries an older outcome.
  fs.renameSync = (from, to) => {
    if (to === current) {
      const row = JSON.parse(fs.readFileSync(from, 'utf8'))
      const result = row.goal?.outcome
      if (row.status === 'running' && result?.status === 'blocked' && failures.includes(result.attempts) &&
          result.attempts === w.calls.preview.length && !failed.includes(result.attempts)) {
        failed.push(result.attempts)
        throw Error('synthetic projection rename failure')
      }
    }
    return rename(from, to)
  }
  try {
    await w.runner().runSession()
    assert.deepEqual(receipts(), [1])
    assert.equal(w.current().status, 'paused')
    w.boot(); w.write('a.md', V1)
    await w.runner().runSession()
    assert.equal(w.calls.preview.length, 1, 'first durable receipt enforces its cooldown')
    w.advance(picker.MATERIAL_RETRY_MS + 1)
    await w.runner().runSession()
  } finally { fs.renameSync = rename }
  assert.deepEqual(receipts(), [1, 2])
  assert.deepEqual(failed, failures)
  assert.equal(w.current().status, 'paused')
  w.fileHook(() => {}); w.boot(); w.write('a.md', V1)
  w.advance(picker.MATERIAL_RETRY_MS + 1)
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 2, 'a stale paused projection cannot authorize a third attempt')
  assert.deepEqual(receipts(), [1, 2])
  w.write('a.md', V2)
  await w.runner().runSession()
  assert.equal(w.current().status, 'done')
  assert.deepEqual(w.calls.preview.map(v => v.body), [V1, V1, V2])
})

test('H12 source failure and failure to save its blocked receipt are distinguished', async t => {
  const attempts = []
  const failing = { ...activity, noteMaterialResult(id, opts) {
    attempts.push([opts.status, opts.reason]); throw Error('synthetic receipt write error')
  } }
  const w = world(t, { activity: failing }), file = w.write('a.md', V1)
  w.fileHook(() => fs.unlinkSync(file))
  await w.runner().runSession()
  assert.deepEqual(attempts, [['blocked', 'source-unavailable']])
  assert.equal(w.current().status, 'paused')
  assert.equal(w.current().pauseWhy, 'material-result-save-failed')
  assert.equal(w.current().goal.outcome.status, 'pending')
})

test('H12 loss at the final check pauses completion without overwriting an already durable read', async t => {
  const w = world(t), file = w.write('a.md', V1)
  let removed = false
  w.hook(() => {
    if (!removed && w.current()?.goal?.outcome?.status === 'read') {
      fs.unlinkSync(file); removed = true
    }
  })
  await w.runner().runSession()
  assert.ok(removed)
  assert.equal(w.current().status, 'paused')
  assert.equal(w.current().pauseWhy, 'source-unavailable')
  assert.equal(w.current().goal.outcome.status, 'read')
  assert.deepEqual(w.history().filter(r => r.op === 'material-result').map(r => r.goal.outcome.status), ['read'])
  w.write('a.md', V1); w.advance(picker.MATERIAL_RETRY_MS + 1); w.boot()
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 1)
})

test('H12 changing the material space in the same workspace invalidates an in-flight preview', async t => {
  const w = world(t); w.write('a.md', V1)
  w.fileHook(() => { w.changeSpace(); w.write('a.md', V1) })
  await w.runner().runSession()
  assert.equal(w.current().status, 'paused')
  assert.equal(w.current().goal.outcome.status, 'pending')
  assert.equal(w.history().some(r => r.op === 'material-result'), false)
  w.fileHook(() => {}); await w.runner().runSession()
  assert.equal(w.current().status, 'done')
  assert.equal(w.current().goal.source.space, fs.realpathSync(w.space()))
})

test('H12 an activity replaced during preview cannot mutate the replacement or publish a read', async t => {
  const w = world(t); w.write('a.md', V1)
  let replacement
  w.fileHook(() => { replacement = activity.begin({ dir: w.ws(), now: w.now(), kind: 'daze', roleId: 'A' }) })
  await w.runner().runSession()
  assert.ok(replacement)
  assert.equal(w.current().activityId, replacement.activityId)
  assert.equal(w.current().status, 'running')
  assert.equal(w.history().some(r => r.op === 'material-result'), false)
})

test('H12 material outcome owner preserves bytes when original current projection cannot be written', t => {
  const w = world(t)
  const source = { space: w.space(), relative: 'a.md', sha256: 'a'.repeat(64), bytes: 1, mtime: T }
  const p = activity.begin({ dir: w.ws(), now: T, kind: 'files', roleId: 'A', goal: {
    type: 'material-reading', version: 1, expected: 'read-source-excerpt', source, outcome: { status: 'pending' } } })
  const before = fs.readFileSync(activity.currentFile(w.ws()), 'utf8')
  fs.mkdirSync(activity.currentFile(w.ws()) + '.tmp')
  assert.equal(activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T, status: 'read', readChars: 1, sourceSha256: source.sha256 }), null)
  assert.equal(fs.readFileSync(activity.currentFile(w.ws()), 'utf8'), before)
})

test('H12 explicit user withdrawal suppresses the same revision but leaves independent new material eligible', () => {
  const source = { space: 'A', relative: 'a.md', sha256: 'a'.repeat(64), bytes: 5, mtime: T }
  const cur = { status: 'abandoned', kind: 'files', abandonWhy: 'user-changed-mind', updatedAt: T,
    goal: { type: 'material-reading', version: 1, source, outcome: { status: 'pending' } } }
  const base = { now: T, current: cur, history: [], rand: () => 0.99, materials: [source] }
  assert.equal(picker.materialChoice(base, T).empty, true)
  const other = { ...source, relative: 'b.md', sha256: 'b'.repeat(64) }
  assert.equal(picker.materialChoice({ ...base, materials: [source, other] }, T).material.relative, 'b.md')
})

test('H12 legacy night/game/fatigue gates still outrank a concrete material intention', () => {
  const source = { space: 'A', relative: 'a.md', sha256: 'a'.repeat(64), bytes: 5, mtime: T }
  const base = { now: T, materials: [source], rand: () => 0.99 }
  assert.equal(picker.pick({ ...base, gaming: true }).why, 'gaming')
  assert.equal(picker.pick({ ...base, isNight: true }).why, 'night')
  assert.equal(picker.pick({ ...base, vitalityGate: { mode: 'light', kind: 'daze', why: 'overloaded' } }).why, 'overloaded')
})

test('H12 original ledger aggregation preserves consumed sources beyond 120 event rows and rotation', t => {
  const w = world(t)
  const consumed = []
  for (let i = 0; i < 36; i++) {
    const source = { space: w.space(), relative: i + '.md', sha256: i.toString(16).padStart(64, '0'), bytes: 5, mtime: T }
    const p = activity.begin({ dir: w.ws(), now: T + i, kind: 'files', roleId: 'A', goal: {
      type: 'material-reading', version: 1, expected: 'read-source-excerpt', source, outcome: { status: 'pending' } } })
    activity.step(p.activityId, { dir: w.ws(), now: T + i, text: '合成摘录' })
    activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T + i, status: 'read', readChars: 5, sourceSha256: source.sha256 })
    activity.finish(p.activityId, { dir: w.ws(), now: T + i, status: 'done' })
    consumed.push(source)
  }
  assert.equal(activity.recent({ dir: w.ws(), limit: 120 }).some(r => r.goal?.source?.relative === '0.md'), false)
  const original = activity.ledgerFile(w.ws())
  fs.renameSync(original, path.join(path.dirname(original), 'ledger.old-synthetic.jsonl'))
  fs.writeFileSync(original, '')
  const history = activity.materialHistory({ dir: w.ws(), since: T - 1000 })
  assert.equal(history.rows.length, 36)
  const result = picker.materialChoice({ now: T + 100, materials: consumed.slice(0, 32), materialHistory: history.rows }, T + 100)
  assert.equal(result.empty, true)
})

test('H12 ledger append failure cannot create a successful read or completion; projection failure retains journal evidence', t => {
  const w = world(t)
  const source = { space: w.space(), relative: 'a.md', sha256: 'a'.repeat(64), bytes: 1, mtime: T }
  const p = activity.begin({ dir: w.ws(), now: T, kind: 'files', roleId: 'A', goal: {
    type: 'material-reading', version: 1, expected: 'read-source-excerpt', source, outcome: { status: 'pending' } } })
  const append = fs.appendFileSync
  try {
    fs.appendFileSync = (file, ...args) => { if (file === activity.ledgerFile(w.ws())) throw Error('synthetic ledger denial'); return append(file, ...args) }
    assert.equal(activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T, status: 'read', readChars: 1, sourceSha256: source.sha256 }), null)
    assert.equal(w.current().goal.outcome.status, 'pending')
    assert.equal(activity.finish(p.activityId, { dir: w.ws(), now: T, status: 'done' }), null)
  } finally { fs.appendFileSync = append }
  fs.mkdirSync(activity.currentFile(w.ws()) + '.tmp')
  assert.equal(activity.noteMaterialResult(p.activityId, { dir: w.ws(), now: T, status: 'read', readChars: 1, sourceSha256: source.sha256 }), null)
  assert.equal(activity.materialHistory({ dir: w.ws() }).rows[0].goal.outcome.status, 'read')
})

test('H12 damaged or missing ledger cannot silently authorize old work after replacement or restart', async t => {
  for (const damage of ['missing', 'corrupt']) {
    const w = world(t); w.write('a.md', V1)
    await w.runner().runSession()
    assert.equal(w.calls.preview.length, 1)
    const other = activity.begin({ dir: w.ws(), now: w.now(), kind: 'daze' })
    activity.finish(other.activityId, { dir: w.ws(), now: w.now(), status: 'done' })
    const ledger = activity.ledgerFile(w.ws())
    if (damage === 'missing') fs.unlinkSync(ledger)
    else { fs.writeFileSync(ledger, '{bad'); fs.utimesSync(ledger, new Date(T), new Date(T)) }
    w.boot(); await w.runner().runSession()
    w.boot(); await w.runner().runSession()
    assert.equal(w.calls.preview.length, 1, damage)
  }
})

test('H12 paused legacy file progress cannot force a read without an eligible source', () => {
  const current = { kind: 'files', status: 'paused', updatedAt: T, progress: { text: '上次打开了摘要' } }
  const plan = picker.pick({ now: T, current, materials: [], rand: () => 0.99 })
  assert.notEqual(plan.kind, 'files')
})
