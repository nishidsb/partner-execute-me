'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const rhythm = require('../src/main/companion/rhythm')
const cadence = require('../src/main/companion/personaCadence')

test('N4 actual getRhythm rejects full-screen game even when desktop CPU trial admits observation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = source.indexOf('function getRhythm ()'), end = source.indexOf('\nlet watchMod', start)
  assert.ok(start >= 0 && end > start)
  let game = true, gate = { ok: true }, captured, pathAccess = 0, time = Date.UTC(2026, 11, 12, 6)
  const context = {
    rhythmInst: null,
    cfg: () => ({ desktopAwarenessGameCpuTrial: true }),
    personaCadenceNow: () => cadence.resolve(cadence.derive({ persona: '外向热闹粘人' }), { level: 'more' }),
    activeExpressionGate: () => gate,
    isGameHeavyNow: () => game,
    userAwakeNow: () => true,
    inner: { snubStreakNow: () => 0 }, log: () => {},
    rhythm: { createRhythm: options => {
      captured = rhythm.createRhythm({ ...options, now: () => time, rand: () => 0.5 })
      return captured
    } },
    require: name => {
      if (name === 'node:path') return path
      if (name === 'node:fs') return { readFileSync () { pathAccess++; throw Error('synthetic empty store') }, writeFileSync () { pathAccess++ } }
      if (name === 'electron') return { app: { getPath: () => 'synthetic-n4' } }
      throw Error('unexpected dependency ' + name)
    }
  }
  vm.createContext(context)
  vm.runInContext(source.slice(start, end) + '\nthis.get = getRhythm', context)
  const beat = context.get()
  assert.equal(beat, captured)
  for (const method of ['ask', 'askFree', 'poke']) assert.deepEqual(beat[method]('talk'), { ok: false, why: 'game' }, method)
  game = false
  for (const why of ['user-sleep', 'focused', 'busy', 'paused', 'input-unknown']) {
    gate = { ok: false, why }
    for (const method of ['ask', 'askFree', 'poke']) assert.deepEqual(beat[method]('talk'), { ok: false, why })
  }
  gate = { ok: true }
  time += 4 * 60 * 60 * 1000
  assert.equal(beat.ask('talk').ok, true)
  assert.equal(beat.askFree('talk').ok, true)
  assert.ok(pathAccess >= 1, 'production owner restoration still runs against the synthetic adapter')
})
