'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vitality = require('../src/main/companion/vitality')

const MIN = 60 * 1000
const START = 1000

function write (st, event = {}) {
  return vitality.noteActivity(st, { kind: 'write', progressed: false, subject: 'same artifact', ...event })
}

function assertLabor (st, ms) {
  assert.equal(st.engagedMs, ms)
  assert.ok(Math.abs(st.load - (20 + vitality.RATE.write.load * ms / MIN)) < 1e-8)
  assert.ok(Math.abs(st.recovery - (60 + vitality.RATE.write.recovery * ms / MIN)) < 1e-8)
}

test('explicit zero labor remains zero through stage display intervals', () => {
  const st = vitality.blank(START)
  write(st, { ms: 10 * MIN, activeMs: 0, intervalMs: 10 * MIN, now: START + 10 * MIN })
  assertLabor(st, 0)
  assert.equal(st.stall, 0, 'displaying a stage is not a stalled effective attempt')
  assert.equal(vitality.gateOf(st, START + 10 * MIN).mode, 'work')
})

test('explicit labor is capped by elapsed after all excluded durations', () => {
  const st = vitality.blank(START)
  write(st, {
    ms: 10 * MIN, activeMs: 5 * MIN,
    modelWaitMs: 2 * MIN, intervalMs: 4 * MIN, simulationMs: 2 * MIN, offlineMs: MIN,
    now: START + 10 * MIN
  })
  assertLabor(st, MIN)
  assert.equal(st.stall, 1)
})

for (const key of ['modelWaitMs', 'intervalMs', 'simulationMs', 'offlineMs']) {
  test(key + ' never becomes labor when an active claim exceeds available time', () => {
    const st = vitality.blank(START)
    write(st, { ms: 2 * MIN, activeMs: 2 * MIN, [key]: 2 * MIN, now: START + 2 * MIN })
    assertLabor(st, 0)
    assert.equal(st.stall, 0)
  })
}

test('oversized session duration cannot evade exclusions in a short unsettled gap', () => {
  const st = vitality.blank(START)
  write(st, { ms: 10 * MIN, activeMs: 10 * MIN, intervalMs: 200, now: START + 500 })
  assertLabor(st, 300)
})

test('explicit labor can omit total ms but still cannot exceed unsettled elapsed', () => {
  const st = vitality.blank(START)
  write(st, { activeMs: 5000, modelWaitMs: 1000, now: START + 3000 })
  assertLabor(st, 2000)
})

test('modelWaitMs and legacy waitMs describe the same excluded wait', () => {
  const st = vitality.blank(START)
  write(st, { ms: 10 * MIN, activeMs: 10 * MIN, waitMs: 4 * MIN, modelWaitMs: 3 * MIN, now: START + 10 * MIN })
  assertLabor(st, 6 * MIN)
})

test('legacy ms-minus-wait calls keep their original accounting', () => {
  const st = vitality.blank(START)
  write(st, { ms: 10 * MIN, waitMs: 4 * MIN, now: START + 10 * MIN })
  assertLabor(st, 6 * MIN)
  assert.equal(st.stall, 1)
})

test('new exclusions also protect callers that have not supplied activeMs yet', () => {
  const st = vitality.blank(START)
  write(st, { ms: 10 * MIN, intervalMs: 9 * MIN, now: START + 10 * MIN })
  assertLabor(st, MIN)
})

for (const activeMs of [0, -1, NaN, Infinity, -Infinity, undefined]) {
  test('invalid or zero explicit labor does not fall back to session duration: ' + String(activeMs), () => {
    const st = vitality.blank(START)
    write(st, { ms: 10 * MIN, activeMs, now: START + 10 * MIN })
    assertLabor(st, 0)
    assert.equal(st.stall, 0)
  })
}

test('invalid duration claims cannot increase the explicit labor budget', () => {
  for (const key of ['ms', 'waitMs', 'modelWaitMs', 'intervalMs', 'simulationMs', 'offlineMs']) {
    for (const value of [-1, NaN, Infinity, -Infinity]) {
      const st = vitality.blank(START)
      write(st, { ms: MIN, activeMs: MIN, [key]: value, now: START + MIN })
      assertLabor(st, 0)
      assert.equal(st.stall, 0, key + '=' + String(value))
    }
  }
})

test('duplicate reports at the same time cannot add labor or a stalled attempt', () => {
  const st = vitality.blank(START)
  const event = { ms: MIN, activeMs: MIN, now: START + MIN }
  write(st, event)
  write(st, event)
  assertLabor(st, MIN)
  assert.equal(st.stall, 1)
})

test('zero and backwards clock timestamps cannot manufacture elapsed labor', () => {
  for (const now of [0, START - 1]) {
    const st = vitality.blank(START)
    write(st, { ms: MIN, activeMs: MIN, now })
    assertLabor(st, 0)
    assert.equal(st.updatedAt, now)
  }
})

test('save and reload do not turn simulation or offline time into resumed labor', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-vitality-accounting-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const st = vitality.blank(START)
  write(st, { ms: MIN, activeMs: MIN, progressed: true, now: START + MIN })
  assert.equal(vitality.save(dir, st), true)
  const resumed = vitality.load(dir)
  const now = START + 61 * MIN
  write(resumed, { ms: 60 * MIN, activeMs: 60 * MIN, simulationMs: 30 * MIN, offlineMs: 30 * MIN, now })
  assert.equal(resumed.engagedMs, 0, 'the old continuous effort expires across a long gap')
  assert.equal(resumed.load, st.load)
  assert.equal(resumed.recovery, st.recovery)
  assert.equal(resumed.stall, 0)
})

test('failed explicit work retains existing failure semantics', () => {
  const st = vitality.blank(START)
  write(st, { ms: MIN, activeMs: MIN, outcome: 'save-failed', now: START + MIN })
  assert.equal(st.engagedMs, 0)
  assert.equal(st.stall, 0)
  assert.equal(st.load, 20 + vitality.RATE.write.load * 0.5)
})
