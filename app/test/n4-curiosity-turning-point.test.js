'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createCuriosity } = require('../src/main/companion/curiosity')

const NOW = Date.UTC(2026, 11, 12, 6)
const FRESH = { id: 'verified-input-edge', at: NOW - 1000, expiresAt: NOW + 89000 }

async function run ({ level = 'normal', point = FRESH, random = 0.3, gate = true, free = false, expression = true } = {}) {
  const seen = { said: 0, rhythm: 0, asked: 0, noted: 0 }
  const instance = createCuriosity({
    now: () => NOW,
    cfgGet: () => ({ curiosityOn: true }),
    presence: () => 'here',
    localFree: () => free,
    eligibility: () => ({ ok: true }),
    expressionEligibility: () => ({ ok: expression }),
    turningPoint: () => point,
    proactivePreference: () => ({ level, mult: level === 'less' ? 2.5 : level === 'more' ? 0.6 : 1 }),
    rand: () => random,
    collect: async () => ({}),
    ask: async () => { seen.asked++; return { act: '翻了自己的笔记', thought: '这个小想法还挺有趣' } },
    note: () => { seen.noted++ },
    rhythm: {
      ask: () => { seen.rhythm++; return { ok: gate } },
      askFree: () => { seen.rhythm++; return { ok: gate } },
      note: () => {}
    },
    say: async () => { seen.said++; return { displayed: true } }
  })
  const result = await instance.once()
  return { result, seen }
}

test('N4 curiosity actual once weights fresh transitions for normal, less and more', async () => {
  for (const [level, random] of [['normal', 0.3], ['less', 0.12], ['more', 0.5]]) {
    const fresh = await run({ level, random })
    const ordinary = await run({ level, random, point: null })
    assert.equal(fresh.result.spoke, true, level)
    assert.equal(ordinary.result.spoke, false, level)
    assert.equal(fresh.seen.asked, 1)
    assert.equal(ordinary.seen.asked, 1, 'self work continues without an expression opportunity')
    assert.equal(ordinary.seen.noted, 1)
  }
})

test('N4 curiosity rejects stale/future/invalid transition hints and preserves explicit less priority', async () => {
  for (const point of [
    { ...FRESH, at: NOW - 90001 },
    { ...FRESH, at: NOW + 1 },
    { ...FRESH, at: NaN },
    { ...FRESH, expiresAt: NOW },
    { ...FRESH, id: '' }
  ]) assert.equal((await run({ point })).result.spoke, false)
  assert.equal((await run({ level: 'less', random: 0.3 })).result.spoke, false)
  assert.equal((await run({ level: 'normal', random: 0.3 })).result.spoke, true)
})

test('N4 curiosity transition never bypasses local/cloud rhythm or expression eligibility', async () => {
  for (const free of [false, true]) {
    const rhythmBlocked = await run({ free, gate: false, random: 0 })
    assert.equal(rhythmBlocked.result.spoke, false)
    assert.equal(rhythmBlocked.seen.rhythm, 1)
    assert.equal(rhythmBlocked.seen.said, 0)
    const expressionBlocked = await run({ free, expression: false, random: 0 })
    assert.equal(expressionBlocked.result.spoke, false)
    assert.equal(expressionBlocked.seen.rhythm, 0)
    assert.equal(expressionBlocked.seen.said, 0)
  }
})
