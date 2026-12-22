'use strict'
/**
 * H1.7-interaction-pref-intent: explicit more-reminder phrasing, time-scoped
 * scenes, and guards so busy/topic-switch/stop phrases do not become durable
 * preference reversals or revocations.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pref = require('../src/main/companion/interactionPref')
const DAY = 86400000
const T = 1700000000000
const tmp = t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-intent-'))
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  return ws
}
const applyOne = (ws, text, now) => {
  const got = pref.extract(text, { items: pref.load(ws).items, now })
  assert.equal(got.length, 1, 'expected one preference: ' + text)
  const receipt = pref.apply(ws, got[0], { source: 'chat', now })
  assert.equal(receipt.ok, true)
  return got[0]
}

test('natural more-reminder requests extract nudge/more; negated more still resolves to less', () => {
  for (const text of ['以后多提醒我', '以后多提醒我一点', '以后多催我一点', '以后多找我']) {
    const got = pref.extract(text, { items: [], now: T })
    assert.equal(got.length, 1, text)
    assert.equal(got[0].scope, 'nudge', text)
    assert.equal(got[0].action, 'more', text)
    assert.equal(got[0].retention, 'until-superseded', text)
  }
  const work = pref.extract('以后工作时多提醒我', { items: [], now: T })
  assert.equal(work.length, 1)
  assert.equal(work[0].scope, 'nudge')
  assert.equal(work[0].action, 'more')
  assert.equal(work[0].scene, 'work')
  const leisure = pref.extract('以后休息时多提醒我', { items: [], now: T })
  assert.equal(leisure.length, 1)
  assert.equal(leisure[0].action, 'more')
  assert.equal(leisure[0].scene, 'leisure')
  const negated = pref.extract('以后不要多提醒我', { items: [], now: T })
  assert.equal(negated.length, 1)
  assert.equal(negated[0].action, 'less', 'negation keeps priority over the new more rule')
})

test('scene extraction uses time context, not a bare work topic; weekend/rest work-topic requests do not suppress work hours', t => {
  const weekend = pref.extract('以后周末别提醒我工作的事', { items: [], now: T })
  assert.equal(weekend.length, 1)
  assert.equal(weekend[0].scope, 'nudge')
  assert.equal(weekend[0].action, 'less')
  assert.equal(weekend[0].scene, 'leisure', 'weekend is leisure even though the object mentions work')
  const topic = pref.extract('以后少问我工作的事', { items: [], now: T })
  assert.equal(topic.length, 1)
  assert.equal(topic[0].scope, 'question')
  assert.equal(topic[0].action, 'less')
  assert.equal(topic[0].scene, 'any', 'work topic is not work-hours scope')
  assert.equal(pref.extract('以后工作时别提醒我', { items: [], now: T })[0].scene, 'work')
  assert.equal(pref.extract('以后休息时别提醒我工作的事', { items: [], now: T })[0].scene, 'leisure')

  const ws = tmp(t)
  applyOne(ws, '以后周末别提醒我工作的事', T)
  assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).level, 'less')
  assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).level, 'normal')
})

test('busy/topic-switch short phrases do not permanently reverse a durable question/more preference; explicit correction still works', t => {
  const ws = tmp(t)
  applyOne(ws, '以后多问一点', T)
  const items = pref.load(ws).items
  assert.deepEqual(pref.extract('别问了，我换题', { items, now: T + 1000 }), [])
  assert.deepEqual(pref.extract('先别追问了，我有点忙', { items, now: T + 2000 }), [])
  assert.equal(pref.load(ws).items.length, 1)
  assert.equal(pref.allows(ws, 'question', T + 3000, { scene: 'any' }).level, 'more')
  assert.equal(pref.allows(ws, 'question', T + 62 * DAY, { scene: 'any' }).level, 'more')

  const ws2 = tmp(t)
  applyOne(ws2, '以后一直安静一点', T)
  const corrected = pref.extract('其实你可以多说一点', { items: pref.load(ws2).items, now: T + 1 })
  assert.equal(corrected.length, 1)
  assert.equal(corrected[0].scope, 'proactive')
  assert.equal(corrected[0].action, 'more')
  assert.equal(corrected[0].retention, 'until-superseded')
})

test('bare stop/topic-switch after 算了 does not revoke; explicit 当我没说过 still resets', t => {
  const ws = tmp(t)
  applyOne(ws, '以后多问一点', T)
  const items = pref.load(ws).items
  assert.deepEqual(pref.extract('算了，别说了', { items, now: T + 1 }), [])
  assert.deepEqual(pref.extract('算了，别问了，我换题', { items, now: T + 2 }), [])
  assert.equal(pref.allows(ws, 'question', T + 3, { scene: 'any' }).level, 'more')
  const reset = pref.extract('算了，当我没说过', { items, now: T + 4 })
  assert.equal(reset.length, 1)
  assert.equal(reset[0].action, 'reset')
  assert.equal(reset[0].retention, 'until-superseded')
})
