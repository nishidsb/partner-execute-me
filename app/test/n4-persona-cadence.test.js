'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { derive, resolve } = require('../src/main/companion/personaCadence')
const { createRhythm, sampleFreeGap, dailyMaxOf } = require('../src/main/companion/rhythm')
const { createPresenceGate } = require('../src/main/companion/presenceGate')

const outgoing = derive({ persona: '开朗热闹，外向直率，喜欢主动分享生活中的小事。' })
const reserved = derive({ persona: '安静内敛，克制寡言，更习惯默默陪伴。' })
const noon = new Date(2026, 11, 12, 12).getTime()

function beat (cadence, additions = {}) {
  const clock = { t: noon }
  const instance = createRhythm({ now: () => clock.t, rand: () => 0.5, awake: () => true,
    cfgGet: () => ({ proactivePerHour: 3, proactiveMinGapSec: 30 }),
    getCadence: () => cadence, ...additions })
  return { instance, clock }
}

test('N4: card cadence is deterministic, pure and gives bounded established growth a small influence', () => {
  assert.equal(outgoing.archetype, 'outgoing')
  assert.equal(reserved.archetype, 'reserved')
  assert.ok(outgoing.proactiveScale > reserved.proactiveScale)
  assert.ok(outgoing.freeGapScale < reserved.freeGapScale)
  assert.ok(outgoing.gestureBias < reserved.gestureBias)
  const input = { persona: '外向开朗', habits: [{ desc: '先听完再回应', strength: 0.8 }],
    tastes: [{ what: '主动分享小事', polarity: 'dislike' }],
    personaGrowth: [{ proposed: '尊重你的安静时间', active: false }] }
  const before = JSON.stringify(input)
  assert.deepEqual(derive(input), derive(input))
  assert.equal(JSON.stringify(input), before, 'the projection never edits cards or growth')
  assert.equal(derive(input).archetype, 'outgoing', 'small habits cannot replace the core temperament')
  assert.ok(derive(input).freeGapScale > derive({ persona: input.persona }).freeGapScale)
  assert.equal(derive({ persona: '外向', habits: [{ what: '先听完', strength: 0.1 }] }).freeGapScale,
    derive({ persona: '外向' }).freeGapScale, 'weak unestablished habits have no effect')
  assert.equal(derive({ persona: '并不外向，也不是健谈的人。' }).archetype, 'balanced')
  assert.equal(derive({ persona: '外向开朗', temperament: 'reserved' }).archetype, 'reserved')
  assert.ok(Object.isFrozen(derive(input)))
})

test('N4: actual habit desc and taste polarity protocols affect cadence without reversing dislikes', () => {
  const base = derive({ persona: '外向开朗' })
  assert.ok(derive({ persona: '外向开朗', habits: [{ desc: '先倾听再回应', strength: 0.8 }] }).freeGapScale > base.freeGapScale)
  for (const taste of [
    { what: '主动分享小事', polarity: 'dislike' },
    { what: '主动分享小事', polarity: -1 },
    { what: '主动分享小事', reason: '不喜欢主动分享' },
    { what: '不喜欢主动分享小事' }
  ]) assert.deepEqual(derive({ persona: '外向开朗', tastes: [taste] }), base, JSON.stringify(taste))
  assert.ok(derive({ persona: '外向开朗', tastes: [{ what: '主动分享小事', polarity: 'LIKE', reason: '旧的不喜欢记录' }] }).freeGapScale < base.freeGapScale,
    'explicit like remains authoritative over legacy reason text')
  assert.deepEqual(derive({ persona: '外向开朗', habits: [{ desc: '不想先听完', strength: 0.8 }] }), base)
})

test('N4: both local free and cloud rhythm respond to the same current card projection', () => {
  assert.ok(sampleFreeGap({}, () => 0.5, outgoing) < sampleFreeGap({}, () => 0.5, reserved))
  const a = beat(outgoing), b = beat(reserved)
  a.instance.note('talk'); b.instance.note('talk')
  a.clock.t += 35_000; b.clock.t += 35_000
  assert.equal(a.instance.askFree('talk').ok, true)
  assert.equal(b.instance.askFree('talk').why, 'min-gap', 'quiet personality has a longer physical breathing space')
  assert.ok(a.instance.status().perHour > b.instance.status().perHour)
  assert.ok(a.instance.status().nextInMs < b.instance.status().nextInMs)
  const later = Math.ceil((a.instance.status().nextInMs + b.instance.status().nextInMs) / 2)
  a.clock.t += later; b.clock.t += later
  assert.equal(a.instance.ask('talk').ok, true)
  assert.equal(b.instance.ask('talk').why, 'not-yet')
})

test('N4: an explicit user timing preference replaces card timing on both routes', () => {
  const lessOutgoing = resolve(outgoing, { level: 'less', mult: 2.5 })
  const lessReserved = resolve(reserved, { level: 'less', mult: 2.5 })
  const moreReserved = resolve(reserved, { level: 'more', mult: 0.6 })
  assert.deepEqual(resolve(lessOutgoing), lessOutgoing, 'host-resolved preferences survive downstream normalization')
  assert.equal(sampleFreeGap({}, () => 0.5, lessOutgoing), sampleFreeGap({}, () => 0.5, lessReserved))
  assert.ok(sampleFreeGap({}, () => 0.5, lessOutgoing) > sampleFreeGap({}, () => 0.5, outgoing))
  assert.ok(sampleFreeGap({}, () => 0.5, moreReserved) < sampleFreeGap({}, () => 0.5, reserved))
  const a = beat(lessOutgoing), b = beat(lessReserved), c = beat(moreReserved)
  for (const row of [a, b, c]) { row.instance.note('talk'); row.clock.t += 35_000 }
  assert.equal(a.instance.askFree('talk').why, 'min-gap')
  assert.equal(b.instance.askFree('talk').why, 'min-gap')
  assert.equal(c.instance.askFree('talk').ok, true)
  assert.equal(a.instance.status().perHour, b.instance.status().perHour)
  assert.equal(a.instance.status().nextInMs, b.instance.status().nextInMs)
})

test('N4: real presence-domain sleep, fullscreen, focus and busy gates outrank persona and explicit more', () => {
  let sleeping = false, game = false, focused = false, busy = false
  const presence = createPresenceGate({
    presence: { createPresence: () => ({ get: () => ({}), state: () => 'here' }) },
    inputSource: { singleton: { snapshot: () => ({ available: true, humanIdleMs: 1000 }) }, idleSec: () => 1 },
    activeCompanionship: require('../src/main/companion/activeCompanionship'),
    contactSessionMod: { createContactSession: () => ({ read: () => ({ active: true, until: noon + 100000 }), reset: () => {} }) },
    sleepQuietNow: () => sleeping, getNudgeRec: () => ({}),
    cfg: () => ({ focusUntil: focused ? Date.now() + 10000 : 0 }), study: { active: () => false },
    getStudySess: () => null, inner: { hushAllows: () => true }, chatBusy: () => busy,
    isGameHeavyNow: () => game,
    getPetBridge: () => ({ voiceStats: () => ({}), speaking: () => false }),
    getPowerMonitor: () => ({ getSystemIdleState: () => 'active' }), getInUse: () => ({ now: () => false })
  })
  const { instance } = beat(resolve(outgoing, { level: 'more' }), { presenceGate: () => presence.activeExpressionGate() })
  assert.equal(instance.askFree('talk').ok, true)
  for (const block of ['sleep', 'game', 'focus', 'busy']) {
    sleeping = block === 'sleep'; game = block === 'game'; focused = block === 'focus'; busy = block === 'busy'
    assert.equal(instance.askFree('talk').ok, false, block + ' local')
    assert.equal(instance.ask('talk').ok, false, block + ' cloud')
    assert.equal(instance.poke('real transition').ok, false, block + ' poke')
  }
})

test('N4: the two routes preserve physical floors, local quota freedom and the existing cloud daily ceiling', () => {
  const { instance, clock } = beat(resolve(outgoing, { level: 'more' }))
  assert.ok(instance.status().dailyMax <= dailyMaxOf(3), 'extroversion and more never expand the daily ceiling')
  instance.note('talk')
  clock.t += 19_999
  assert.equal(instance.askFree('talk').why, 'min-gap')
  clock.t += 60_000
  assert.equal(instance.askFree('talk').ok, true)
  for (let n = 0; n < dailyMaxOf(3); n++) { clock.t += 2 * 60_000; instance.note('talk') }
  clock.t += 60_000
  assert.equal(instance.ask('talk').why, 'daily-cap')
  assert.equal(instance.askFree('talk').ok, true, 'local mode retains its established no-cloud-quota contract')
  for (let n = 0; n < 100; n++) assert.ok(sampleFreeGap({ talkFreeMinGapSec: 20 }, () => n / 100, resolve(outgoing, { level: 'more' })) >= 20_000)
})

test('N4: a role projection is read live without a parallel cadence cache or persisted schedule reset', () => {
  let current = outgoing
  const { instance, clock } = beat(outgoing, { getCadence: () => current })
  instance.note('talk')
  clock.t += 35_000
  assert.equal(instance.askFree('talk').ok, true)
  current = reserved
  assert.equal(instance.askFree('talk').why, 'min-gap')
  current = outgoing
  assert.equal(instance.askFree('talk').ok, true)
})
