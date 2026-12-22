'use strict'
/**
 * H1.7-pref-parse-acceptance-fix: rework of the three deterministic
 * interactionPref.extract defects returned by independent acceptance of rc.57.
 * F1 negated 多找我 must be nudge/less; F2 explicit revocation/busy-is-over
 * must not be swallowed by transient guards; F3 bare time adverbials keep
 * work/leisure scope while topic objects such as 工作的事 stay global any.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pref = require('../src/main/companion/interactionPref')
const T = 1700000000000
const DAY = 86400000
const tmp = t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-parse-fix-'))
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  return ws
}
const extract = (text, items, now = T) => pref.extract(text, { items: items || [], now })
const applyText = (ws, text, now = T) => {
  const got = extract(text, pref.load(ws).items, now)
  assert.equal(got.length, 1, 'expected one preference: ' + text)
  const receipt = pref.apply(ws, got[0], { source: 'chat', now })
  assert.equal(receipt.ok, true, 'apply ok: ' + text)
  assert.equal(receipt.committed, true, 'apply committed: ' + text)
  return got[0]
}

/* ---------------- F1: negation priority for 多找我 ---------------- */

test('F1 negated 别/不要/不用 + 多找我(聊天) persists nudge/less with mult 2.5', t => {
  for (const text of ['以后别多找我', '以后不要多找我', '以后不用多找我', '以后别多找我聊天']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    assert.equal(item.retention, 'until-superseded', text)
    const stored = pref.load(ws).items
    assert.equal(stored.length, 1, text)
    assert.equal(stored[0].action, 'less', text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'less', text)
    assert.equal(a.mult, 2.5, text)
  }
})

test('F1 positive more, existing negative controls and double negation keep their direction', t => {
  for (const text of ['以后多提醒我', '以后多催我', '以后多找我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text)
    assert.equal(item.retention, 'until-superseded', text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'more', text)
    assert.equal(a.mult, 0.6, text)
  }
  {
    const ws = tmp(t)
    const item = applyText(ws, '以后工作时多提醒我', T)
    assert.equal(item.scope, 'nudge')
    assert.equal(item.action, 'more')
    assert.equal(item.scene, 'work')
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).level, 'more')
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).level, 'normal')
  }
  for (const text of ['以后不要多提醒我', '以后别多催我', '以后不要多催我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'any' }).level, 'less', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'any' }).mult, 2.5, text)
  }
  for (const text of ['以后不要少提醒我', '以后不要少找我', '以后别少找我']) {
    const got = extract(text, [], T)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].scope, 'nudge', text)
    assert.equal(got[0].action, 'more', text, 'double negation means more: ' + text)
  }
})

/* ---------------- F2: explicit revocation and busy-finished correction ---------------- */

test('F2 explicit cancel/undo revokes durable quiet baseline to normal, including with 以后', t => {
  for (const follow of ['取消安静模式', '撤销安静一点的设置', '以后取消安静模式']) {
    const ws = tmp(t)
    const base = applyText(ws, '以后一直安静一点', T)
    assert.equal(base.scope, 'proactive')
    assert.equal(base.action, 'less')
    assert.equal(base.scene, 'any')
    assert.equal(base.retention, 'until-superseded')
    const before = pref.load(ws).items
    assert.equal(before.length, 1)
    assert.equal(pref.allows(ws, 'proactive', T + 500, { scene: 'any' }).level, 'less')

    const got = extract(follow, before, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'proactive', follow)
    assert.equal(got[0].action, 'reset', follow)
    assert.equal(got[0].scene, 'any', follow)
    assert.equal(got[0].retention, 'until-superseded', follow)
    assert.equal(got[0].why, '撤销', follow)
    const receipt = pref.apply(ws, got[0], { source: 'chat', now: T + 1000 })
    assert.equal(receipt.ok, true, follow)
    assert.equal(receipt.committed, true, follow)
    const after = pref.load(ws).items
    assert.equal(after.length, 2, follow)
    assert.equal(after[0].id, base.id || before[0].id)
    assert.equal(after[0].supersededBy, after[1].id, follow)
    assert.equal(after[1].action, 'reset', follow)
    assert.equal(after.filter(x => x.scope === 'proactive' && x.action === 'less' && !x.supersededBy).length, 0, follow)
    const a = pref.allows(ws, 'proactive', T + 2000, { scene: 'any' })
    assert.equal(a.level, 'normal', follow)
    assert.equal(a.mult, 1, follow)
  }
})

test('F2 busy-finished and no-longer-busy corrections turn question/less into question/more', t => {
  for (const follow of ['我忙完了，多问一点吧', '现在不忙了，多问一点吧']) {
    const ws = tmp(t)
    const base = applyText(ws, '以后少问我', T)
    assert.equal(base.scope, 'question')
    assert.equal(base.action, 'less')
    assert.equal(base.scene, 'any')
    assert.equal(base.retention, 'until-superseded')
    assert.equal(pref.allows(ws, 'question', T + 500, { scene: 'any' }).level, 'less')
    assert.equal(pref.allows(ws, 'question', T + 500, { scene: 'any' }).mult, 2.5)

    const items = pref.load(ws).items
    const got = extract(follow, items, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'question', follow)
    assert.equal(got[0].action, 'more', follow)
    assert.equal(got[0].scene, 'any', follow)
    assert.equal(got[0].retention, 'until-superseded', follow)
    assert.equal(got[0].why, '纠正', follow)
    const receipt = pref.apply(ws, got[0], { source: 'chat', now: T + 1000 })
    assert.equal(receipt.ok, true, follow)
    assert.equal(receipt.committed, true, follow)
    const a = pref.allows(ws, 'question', T + 2000, { scene: 'any' })
    assert.equal(a.level, 'more', follow)
    assert.equal(a.mult, 0.6, follow)
    assert.equal(pref.load(ws).items[0].supersededBy, receipt.added.id, follow)
  }
})

test('F2 original transient guards, explicit resets and no-context/no-prior boundaries hold', t => {
  const ws = tmp(t)
  applyText(ws, '以后多问一点', T)
  let items = pref.load(ws).items
  assert.deepEqual(extract('别问了，我换题', items, T + 1000), [])
  assert.deepEqual(extract('先别追问了，我有点忙', items, T + 2000), [])
  assert.equal(pref.load(ws).items.length, 1)
  assert.equal(pref.allows(ws, 'question', T + 3000, { scene: 'any' }).level, 'more')
  assert.equal(pref.allows(ws, 'question', T + 62 * DAY, { scene: 'any' }).level, 'more')

  const ws2 = tmp(t)
  applyText(ws2, '以后多问一点', T)
  items = pref.load(ws2).items
  assert.deepEqual(extract('算了，别说了', items, T + 1), [])
  assert.deepEqual(extract('算了，别问了，我换题', items, T + 2), [])
  assert.equal(pref.allows(ws2, 'question', T + 3, { scene: 'any' }).level, 'more')

  const wsQuiet = tmp(t)
  applyText(wsQuiet, '以后一直安静一点', T)
  items = pref.load(wsQuiet).items
  assert.deepEqual(extract('算了，别说了', items, T + 1), [], 'bare stop after 算了 never revokes quiet baseline')
  assert.deepEqual(extract('别取消安静模式', items, T + 2), [], 'negated cancellation is not an explicit revoke')
  assert.deepEqual(extract('不要取消安静模式', items, T + 3), [])
  assert.equal(pref.allows(wsQuiet, 'proactive', T + 4, { scene: 'any' }).level, 'less')

  const reset = extract('算了，当我没说过', items, T + 5)
  assert.equal(reset.length, 1)
  assert.equal(reset[0].scope, 'proactive')
  assert.equal(reset[0].action, 'reset')
  assert.equal(reset[0].retention, 'until-superseded')
  const resetReceipt = pref.apply(wsQuiet, reset[0], { source: 'chat', now: T + 5 })
  assert.equal(resetReceipt.committed, true)
  assert.equal(pref.allows(wsQuiet, 'proactive', T + 6, { scene: 'any' }).level, 'normal')

  const wsQuestion = tmp(t)
  applyText(wsQuestion, '以后少问我', T)
  const cancelBar = extract('取消吧', pref.load(wsQuestion).items, T + 10)
  assert.equal(cancelBar.length, 1)
  assert.equal(cancelBar[0].scope, 'question')
  assert.equal(cancelBar[0].action, 'reset')
  assert.equal(cancelBar[0].retention, 'until-superseded')
  assert.equal(pref.apply(wsQuestion, cancelBar[0], { source: 'chat', now: T + 10 }).committed, true)
  assert.equal(pref.allows(wsQuestion, 'question', T + 11, { scene: 'any' }).level, 'normal')

  assert.deepEqual(extract('他说取消安静模式', items, T + 20), [], 'reported speech never revokes')
  assert.deepEqual(extract('如果我说取消安静模式会怎样', items, T + 21), [], 'hypothetical never revokes')
  assert.deepEqual(extract('取消安静模式', [], T + 22), [], 'explicit revoke with no active baseline writes nothing')
  assert.deepEqual(extract('多问一点吧', [], T + 23), [], 'no sustained context and no prior same-scope row stays ephemeral')
  const wsOther = tmp(t)
  applyText(wsOther, '以后多提醒我', T)
  assert.deepEqual(extract('多问一点吧', pref.load(wsOther).items, T + 24), [], 'no prior question row means no implicit correction to persist')

  const wsCorrect = tmp(t)
  applyText(wsCorrect, '以后一直安静一点', T)
  const corrected = extract('其实你可以多说一点', pref.load(wsCorrect).items, T + 25)
  assert.equal(corrected.length, 1)
  assert.equal(corrected[0].scope, 'proactive')
  assert.equal(corrected[0].action, 'more')
  assert.equal(corrected[0].retention, 'until-superseded')
})

/* ---------------- F3: bare time adverbials vs topic objects ---------------- */

test('F3 bare work-time adverbials extract nudge/less/work and only work allows is less', t => {
  for (const text of ['以后上班别提醒我', '以后工作别提醒我', '以后工作时别提醒我', '以后上班时别提醒我', '以后上班的时候别提醒我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'work', text)
    assert.equal(item.retention, 'until-superseded', text)
    const work = pref.allows(ws, 'nudge', T + 1000, { scene: 'work' })
    const leisure = pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' })
    assert.equal(work.level, 'less', text)
    assert.equal(work.mult, 2.5, text)
    assert.equal(leisure.level, 'normal', text)
    assert.equal(leisure.mult, 1, text)
  }
})

test('F3 bare leisure adverbials extract nudge/less/leisure and only leisure allows is less', t => {
  for (const text of ['以后休息别提醒我', '以后休息时别提醒我', '以后休息的时候别提醒我', '以后下班别提醒我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'leisure', text)
    assert.equal(item.retention, 'until-superseded', text)
    const work = pref.allows(ws, 'nudge', T + 1000, { scene: 'work' })
    const leisure = pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' })
    assert.equal(work.level, 'normal', text)
    assert.equal(work.mult, 1, text)
    assert.equal(leisure.level, 'less', text)
    assert.equal(leisure.mult, 2.5, text)
  }
})

test('F3 work-topic objects stay any while explicit leisure time still wins over the work topic', t => {
  for (const [text, scope] of [
    ['以后少问我工作的事', 'question'],
    ['以后少提醒我工作的事', 'nudge'],
    ['以后少提醒我工作上的事', 'nudge'],
    ['以后少提醒我工作方面的事', 'nudge']
  ]) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, scope, text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    assert.equal(item.retention, 'until-superseded', text)
    assert.equal(pref.allows(ws, scope, T + 1000, { scene: 'work' }).level, 'less', text)
    assert.equal(pref.allows(ws, scope, T + 1000, { scene: 'leisure' }).level, 'less', text)
  }
  for (const text of ['以后周末别提醒我工作的事', '以后休息时别提醒我工作的事', '以后休息别提醒我工作的事']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'leisure', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).level, 'less', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).level, 'normal', text)
  }
  for (const text of ['以后上班别提醒我工作的事', '以后工作别提醒我工作方面的事']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'work', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).level, 'less', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).level, 'normal', text)
  }
})
