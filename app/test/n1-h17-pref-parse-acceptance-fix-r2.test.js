'use strict'
/**
 * H1.7-pref-parse-acceptance-fix-r2: second rework of interactionPref.extract.
 * F4 unrelated polite negation + positive 多找我 must stay nudge/more (and
 * 别不找我 is double-negative more); direct negatives of reminders/finding-me
 * must stay less. F5 bare time adverbials keep work/leisure scope, while
 * arbitrary work/commute/rest topic objects stay global any (structural cue,
 * no topic-noun blacklist). F6 explicit 取消/撤销 only bypasses transient
 * guards when it targets a preference/setting, not topic switches or a
 * day's reminders; R1 F1-F3 and original guards remain intact.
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-r2-'))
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

/* ---------------- F4: polite/unrelated negation before positive 多找我 ---------------- */

test('F4 unseen polite/unrelated negations before 多找我 stay nudge/more, committed, mult 0.6; comma variants agree', t => {
  const required = [
    '以后别客气多找我', '以后别不好意思多找我', '以后不要不好意思多找我', '以后不用客气多找我',
    '以后别见外多找我', '以后别害羞多找我', '以后别拘束多找我', '以后不要害羞多找我',
    '以后不用见外多找我', '以后别太客气多找我', '以后不用不好意思多找我', '以后别太见外多找我',
    '以后不必见外多找我'
  ]
  const robotic = []
  for (const neg of ['别', '不要', '不用', '少']) {
    for (const polite of ['客气', '不好意思', '害羞', '见外', '拘束', '太客气', '太见外']) robotic.push('以后' + neg + polite + '多找我')
  }
  for (const text of required.concat(robotic)) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text)
    assert.equal(item.scene, 'any', text)
    assert.equal(item.retention, 'until-superseded', text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'more', text)
    assert.equal(a.mult, 0.6, text)
    assert.equal(pref.load(ws).items[0].action, 'more', text)
  }
  for (const text of ['以后别客气，多找我', '以后别不好意思，多找我', '以后不用客气，多找我', '以后别拘束，多找我', '以后不要害羞，多找我', '以后别太见外，多找我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'any' }).mult, 0.6, text)
  }
  for (const text of ['以后别不找我', '以后不要不找我', '以后别不再找我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text, 'double negation means more: ' + text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'more', text)
    assert.equal(a.mult, 0.6, text)
  }
})

test('F4 direct negated reminders/finding-me stay less; double negation and positive more controls stay more', t => {
  for (const text of ['以后别多找我', '以后不要多找我', '以后不用多找我', '以后别多找我聊天']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    assert.equal(item.retention, 'until-superseded', text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'less', text)
    assert.equal(a.mult, 2.5, text)
  }
  for (const text of ['以后不要多提醒我', '以后别多催我', '以后不要多催我', '以后不用多催我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    const a = pref.allows(ws, 'nudge', T + 1000, { scene: 'any' })
    assert.equal(a.level, 'less', text)
    assert.equal(a.mult, 2.5, text)
  }
  for (const text of ['以后别老是提醒我', '以后别一直打扰我', '以后别太频繁提醒我', '以后不要总是给我弹窗']) {
    const got = extract(text, [], T)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].scope, 'nudge', text)
    assert.equal(got[0].action, 'less', text)
  }
  for (const text of ['以后不要少提醒我', '以后不要少找我', '以后别少找我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'any' }).mult, 0.6, text)
  }
  for (const text of ['以后多提醒我', '以后多催我', '以后多找我']) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'more', text)
    assert.equal(item.retention, 'until-superseded', text)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'any' }).mult, 0.6, text)
  }
  {
    const ws = tmp(t)
    const item = applyText(ws, '以后工作时多提醒我', T)
    assert.equal(item.scope, 'nudge')
    assert.equal(item.action, 'more')
    assert.equal(item.scene, 'work')
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).mult, 0.6)
  }
})

/* ---------------- F5: structural time adverb vs topic object ---------------- */

test('F5 listed work/commute/rest topic objects stay scene=any and apply less to both work and leisure', t => {
  const cases = [
    ['以后少问我工作进展', 'question'], ['以后少问我工作情况', 'question'], ['以后少问我工作安排', 'question'],
    ['以后少问我工作计划', 'question'], ['以后少问我工作任务', 'question'], ['以后少问我工作烦恼', 'question'],
    ['以后少问我工作累不累', 'question'], ['以后少问我工作进度', 'question'], ['以后少问我工作待遇', 'question'],
    ['以后少问我工作环境', 'question'], ['以后少问我工作体验', 'question'], ['以后少问我工作情绪', 'question'],
    ['以后少问我工作趣事', 'question'],
    ['以后少提醒我工作太累的事', 'nudge'], ['以后少提醒我工作不顺心的事', 'nudge'], ['以后少提醒我工作流的事', 'nudge'],
    ['以后少提醒我工作台的事', 'nudge'], ['以后少提醒我工作邮箱的事', 'nudge'], ['以后少提醒我工作笔记的事', 'nudge'],
    ['以后少提醒我上班路上堵车的事', 'nudge'], ['以后少提醒我上班迟到的事', 'nudge'], ['以后少提醒我上班路程的事', 'nudge'],
    ['以后少提醒我上班穿搭的事', 'nudge'],
    ['以后少提醒我休息不足的事', 'nudge'], ['以后少提醒我休息不好的事', 'nudge'], ['以后少提醒我休息室的事', 'nudge'],
    ['以后少提醒我休息质量的事', 'nudge'], ['以后少问我休息够不够', 'question']
  ]
  for (const [text, scope] of cases) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, scope, text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    assert.equal(item.retention, 'until-superseded', text)
    for (const scene of ['work', 'leisure']) {
      const a = pref.allows(ws, scope, T + 1000, { scene })
      assert.equal(a.level, 'less', text + ' @' + scene)
      assert.equal(a.mult, 2.5, text + ' @' + scene)
    }
  }
})

test('F5 more unseen topic nouns stay any (structural cue, not a suffix list)', t => {
  const cases = [
    ['以后少问我工作瓶颈', 'question'], ['以后少问我工作成就感', 'question'], ['以后少提醒我工作待遇问题的事', 'nudge'],
    ['以后少提醒我工作创意的事', 'nudge'], ['以后少提醒我上班通勤的事', 'nudge'], ['以后少提醒我上班距离的事', 'nudge'],
    ['以后少提醒我休息习惯的事', 'nudge'], ['以后少问我休息够不够久', 'question']
  ]
  for (const [text, scope] of cases) {
    const got = extract(text, [], T)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].scope, scope, text)
    assert.equal(got[0].action, 'less', text)
    assert.equal(got[0].scene, 'any', text)
  }
  assert.equal(pref.sceneFromText('以后少问我工作进展'), 'any')
  assert.equal(pref.sceneFromText('以后少提醒我休息质量的事'), 'any')
  assert.equal(pref.sceneFromText('以后休息多不多'), 'any')
  assert.equal(pref.sceneFromText('以后工作了多少年'), 'any')
})

test('F5 explicit time phrases and bare adverbials keep work/leisure scope with the other scene normal', t => {
  const workLess = ['以后上班别提醒我', '以后工作别提醒我', '以后工作时别提醒我', '以后上班时别提醒我', '以后上班的时候别提醒我', '以后工作时间别提醒我', '以后工作的时候别提醒我', '以后上班别提醒我工作的事', '以后上班少提醒我', '以后上班，别提醒我', '以后上班尽量少提醒我', '以后工作最好别再提醒我']
  for (const text of workLess) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'work', text)
    const w = pref.allows(ws, 'nudge', T + 1000, { scene: 'work' })
    const l = pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' })
    assert.equal(w.level, 'less', text)
    assert.equal(w.mult, 2.5, text)
    assert.equal(l.level, 'normal', text)
    assert.equal(l.mult, 1, text)
  }
  {
    const ws = tmp(t)
    const item = applyText(ws, '以后工作多提醒我', T)
    assert.equal(item.scope, 'nudge')
    assert.equal(item.action, 'more')
    assert.equal(item.scene, 'work')
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).mult, 0.6)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).level, 'normal')
  }
  const leisureLess = ['以后休息别提醒我', '以后休息时别提醒我', '以后休息的时候别提醒我', '以后休息时间别提醒我', '以后下班别提醒我', '以后周末别提醒我', '以后放假别提醒我', '以后睡前别提醒我', '以后休息别提醒我工作的事', '以后休息时别提醒我工作的事', '以后周末别提醒我工作的事', '以后休息请少提醒我']
  for (const text of leisureLess) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'leisure', text)
    const w = pref.allows(ws, 'nudge', T + 1000, { scene: 'work' })
    const l = pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' })
    assert.equal(w.level, 'normal', text)
    assert.equal(w.mult, 1, text)
    assert.equal(l.level, 'less', text)
    assert.equal(l.mult, 2.5, text)
  }
  {
    const ws = tmp(t)
    const item = applyText(ws, '以后休息多提醒我', T)
    assert.equal(item.scope, 'nudge')
    assert.equal(item.action, 'more')
    assert.equal(item.scene, 'leisure')
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'leisure' }).mult, 0.6)
    assert.equal(pref.allows(ws, 'nudge', T + 1000, { scene: 'work' }).level, 'normal')
  }
})

test('F5 original topic controls 工作的事/工作上的事/工作方面/工作相关/工作内容 remain any', t => {
  const anyCases = [
    ['以后少问我工作的事', 'question'], ['以后少提醒我工作的事', 'nudge'], ['以后少提醒我工作上的事', 'nudge'],
    ['以后少提醒我工作方面的事', 'nudge'], ['以后少提醒我工作相关的事', 'nudge'], ['以后少提醒我工作内容的事', 'nudge']
  ]
  for (const [text, scope] of anyCases) {
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, scope, text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    for (const scene of ['work', 'leisure']) {
      const a = pref.allows(ws, scope, T + 1000, { scene })
      assert.equal(a.level, 'less', text + ' @' + scene)
      assert.equal(a.mult, 2.5, text + ' @' + scene)
    }
  }
})

/* ---------------- F6: explicit revoke needs a preference target ---------------- */

test('F6 cancelling a topic switch or today reminder never revokes question/more preference', t => {
  for (const text of ['取消换题', '撤销换题', '别换题了，取消刚才那个问题', '我有点忙，取消今天的提醒吧']) {
    const ws = tmp(t)
    const base = applyText(ws, '以后多问一点', T)
    assert.equal(base.scope, 'question')
    assert.equal(base.action, 'more')
    const before = pref.load(ws).items
    const got = extract(text, before, T + 1000)
    assert.deepEqual(got, [], 'must not produce preference reset: ' + text)
    assert.equal(pref.load(ws).items.length, 1, text)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).level, 'more', text)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).mult, 0.6, text)
  }
  const ws = tmp(t)
  applyText(ws, '以后多提醒我', T)
  assert.deepEqual(extract('我有点忙，取消今天的提醒吧', pref.load(ws).items, T + 1000), [])
  assert.equal(pref.allows(ws, 'nudge', T + 2000, { scene: 'any' }).level, 'more')
})

test('F6/R1 F2 explicit preference cancellation and busy-finished correction still work', t => {
  for (const follow of ['取消安静模式', '撤销安静一点的设置', '以后取消安静模式']) {
    const ws = tmp(t)
    const base = applyText(ws, '以后一直安静一点', T)
    assert.equal(base.scope, 'proactive')
    assert.equal(base.action, 'less')
    const got = extract(follow, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'proactive', follow)
    assert.equal(got[0].action, 'reset', follow)
    assert.equal(got[0].retention, 'until-superseded', follow)
    const receipt = pref.apply(ws, got[0], { source: 'chat', now: T + 1000 })
    assert.equal(receipt.committed, true, follow)
    assert.equal(pref.allows(ws, 'proactive', T + 2000, { scene: 'any' }).level, 'normal', follow)
    assert.equal(pref.load(ws).items.filter(x => x.action === 'reset' && !x.supersededBy).length, 1, follow)
  }
  for (const follow of ['取消吧', '算了，当我没说过']) {
    const ws = tmp(t)
    applyText(ws, '以后一直安静一点', T)
    const got = extract(follow, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'proactive', follow)
    assert.equal(got[0].action, 'reset', follow)
    assert.equal(pref.apply(ws, got[0], { source: 'chat', now: T + 1000 }).committed, true, follow)
    assert.equal(pref.allows(ws, 'proactive', T + 2000, { scene: 'any' }).level, 'normal', follow)
  }
  for (const follow of ['我忙完了，多问一点吧', '现在不忙了，多问一点吧']) {
    const ws = tmp(t)
    applyText(ws, '以后少问我', T)
    const got = extract(follow, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'question', follow)
    assert.equal(got[0].action, 'more', follow)
    assert.equal(pref.apply(ws, got[0], { source: 'chat', now: T + 1000 }).committed, true, follow)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).mult, 0.6, follow)
  }
})

test('F6/R1 F2 negated cancellation, stop/topic-switch phrases and original guards still hold', t => {
  const ws = tmp(t)
  applyText(ws, '以后一直安静一点', T)
  for (const text of ['别取消安静模式', '不要取消安静模式', '先别取消安静模式', '别急着取消安静模式', '不用取消安静模式']) {
    assert.deepEqual(extract(text, pref.load(ws).items, T + 1000), [], text)
    assert.equal(pref.allows(ws, 'proactive', T + 2000, { scene: 'any' }).level, 'less', text)
  }
  const wsQ = tmp(t)
  applyText(wsQ, '以后多问一点', T)
  for (const text of ['别问了，我换题', '先别追问了，我有点忙', '算了，别说了', '算了，别问了，我换题']) {
    assert.deepEqual(extract(text, pref.load(wsQ).items, T + 1000), [], text)
    const a = pref.allows(wsQ, 'question', T + 2000, { scene: 'any' })
    assert.equal(a.level, 'more', text)
    assert.equal(a.mult, 0.6, text)
  }
  assert.equal(pref.allows(wsQ, 'question', T + 62 * DAY, { scene: 'any' }).level, 'more')
  const wsQuiet = tmp(t)
  applyText(wsQuiet, '以后一直安静一点', T)
  const corrected = extract('其实你可以多说一点', pref.load(wsQuiet).items, T + 1)
  assert.equal(corrected.length, 1)
  assert.equal(corrected[0].scope, 'proactive')
  assert.equal(corrected[0].action, 'more')
  assert.equal(corrected[0].retention, 'until-superseded')
  assert.deepEqual(extract('他说取消安静模式', pref.load(wsQuiet).items, T + 2), [])
  assert.deepEqual(extract('如果我说取消安静模式会怎样', pref.load(wsQuiet).items, T + 3), [])
  assert.deepEqual(extract('取消安静模式', [], T + 4), [])
})
