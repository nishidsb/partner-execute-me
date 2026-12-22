'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const activity = require('../src/main/companion/activity')
const feedback = require('../src/main/companion/attemptFeedback')
const stageRunner = require('../src/main/companion/stageRunner')

function fixture (t, result) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'h16-yield-'))
  const space = path.join(ws, 'space')
  fs.mkdirSync(space)
  const now = Date.parse('2026-12-22T10:00:00+08:00')
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  let calls = 0
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true }), now: () => now, monotonicNow: () => now,
    rand: () => 0.5, roleId: () => 'role-a', wsDir: () => ws, spaceDir: () => space,
    pickScene: () => 'write',
    writer: {
      route: () => ({ cloud: true }),
      open: () => ({ write: async () => { calls++; return result }, finish () {} })
    },
    inputSource: { snapshot: () => ({ available: true, humanSeq: 0, humanIdleMs: 0 }), on: () => () => {} },
    stage: { start () {}, done () {}, scene () {}, thinking () {}, appendText () {}, fileView () {} },
    spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) },
    workGate: () => ({ ok: true }), userBusy: () => false, sleep: async () => {},
    llm: {}, llmCfg: () => null, tastes: () => [], sharedBlock: () => '',
    log () {}
  })
  return { ws, runner, calls: () => calls, now }
}

test('H1.6 writing-yield from writer is an interruption, never a retry failure', async t => {
  const w = fixture(t, { content: '', reason: 'game-yield' })
  await w.runner.runSession()
  const cur = activity.current(w.ws)
  assert.equal(w.calls(), 1)
  assert.equal(cur.status, 'paused')
  assert.equal(cur.pauseWhy, 'game-yield')
  assert.match(cur.progress.text, /让位|保留/)
  assert.equal(feedback.build({ wsDir: w.ws, now: w.now + 1 }).hold, false)
})

test('H1.6 writing-yield gate denial before writer is structured as user return', async t => {
  const w = fixture(t, { content: 'should not be called' })
  // The writer result is irrelevant: workScopeAllowed denies the request before it runs.
  // This uses an input sequence change, the same owner signal used by production.
  let reads = 0
  const ws = w.ws
  const r = stageRunner.create({
    cfgGet: () => ({ stageOn: true }), now: () => w.now, monotonicNow: () => w.now,
    rand: () => 0.5, roleId: () => 'role-a', wsDir: () => ws, spaceDir: () => path.join(ws, 'space'),
    pickScene: () => 'write',
    writer: { route: () => ({ cloud: true }), open: () => ({ write: async () => { throw Error('must not run') }, finish () {} }) },
    inputSource: { snapshot: () => ({ available: true, humanSeq: reads++ === 0 ? 1 : 2, humanIdleMs: 0 }), on: () => () => {} },
    stage: { start () {}, done () {}, scene () {}, thinking () {}, appendText () {}, fileView () {} },
    spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) },
    workGate: () => ({ ok: true }), userBusy: () => false, sleep: async () => {}, llm: {}, llmCfg: () => null,
    tastes: () => [], sharedBlock: () => '', log () {}
  })
  // The initial snapshot is seq=1; subsequent snapshots are seq=2.
  await r.runSession()
  const cur = activity.current(ws)
  assert.equal(cur.status, 'paused')
  assert.ok(['human-return', 'user-talking'].includes(cur.pauseWhy))
  assert.equal(feedback.build({ wsDir: ws, now: w.now + 1 }).hold, false)
})
