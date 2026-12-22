'use strict'
/**
 * H1.7-pref-parse-acceptance-fix-r5: fifth rework (F12). Polite/concern
 * predicates remain the scope of negation even with prepositional phrases
 * (跟我/对我/和我/给我/给我/…) before them, modal adverbs, or objects and
 * complements after them (怕麻烦我/不好意思麻烦我/嫌我烦/担心麻烦/给我添麻烦/
 * 不敢). The following positive 多提醒/多催我/多找我 is a request → more 0.6.
 * Direct negatives of actions stay less 2.5; F1–F11 controls remain intact.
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-r5-'))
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
function assertNeg (text, scope, action, mult, t, exactScene) {
  const ws = tmp(t)
  const item = applyText(ws, text, T)
  assert.equal(item.scope, scope, text)
  assert.equal(item.action, action, text)
  assert.equal(item.retention, 'until-superseded', text)
  if (exactScene) assert.equal(item.scene, 'any', text)
  const scene = exactScene ? 'any' : (item.scene || 'any')
  const a = pref.allows(ws, scope, T + 1000, { scene })
  assert.equal(a.level, action, text + ' @' + scene)
  assert.equal(a.mult, mult, text + ' @' + scene)
  return item
}
const less = (text, t) => assertNeg(text, 'nudge', 'less', 2.5, t, true)
const more = (text, t) => assertNeg(text, 'nudge', 'more', 0.6, t, true)
const comma = text => text.replace(/(多提醒我|多催我|多找我)$/, '，$1')

test('F12 group A six unprepositioned regressions + comma forms all nudge/more committed 0.6', t => {
  const groupA = ['以后别跟我见外多找我', '以后别跟我客气多找我', '以后别跟我不好意思多找我', '以后别对我见外多找我', '以后别和我客气多找我', '以后不用跟我客气多找我']
  for (const text of groupA) {
    more(text, t)
    more(comma(text), t)
  }
})

test('F12 group B fourteen preposition/object/complement polite requests + comma forms all more 0.6', t => {
  const groupB = ['以后别跟我客气多提醒我', '以后不要跟我客气多提醒我', '以后不用跟我客气多提醒我', '以后别对我客气多提醒我', '以后别对我这么客气多提醒我', '以后别跟我见外多提醒我', '以后别跟我拘束多提醒我', '以后别和我不好意思多提醒我', '以后别跟我不好意思多催我', '以后别怕麻烦我多提醒我', '以后别嫌我烦多提醒我', '以后别不好意思麻烦我多提醒我', '以后别担心麻烦多提醒我', '以后别不敢多提醒我']
  for (const text of groupB) {
    more(text, t)
    more(comma(text), t)
  }
})

test('F12 unseen preposition/object/concern polite variants and comma forms all more 0.6', t => {
  const unseen = ['以后别对我见外多找我', '以后别给我客气多提醒我', '以后别对我拘谨多催我', '以后不用对我这么客气多提醒我', '以后别跟我扭捏多催我', '以后别怕麻烦我多催我', '以后别不好意思麻烦我多找我', '以后别怕给我添麻烦多提醒我', '以后别嫌我麻烦多提醒我', '以后别担心麻烦我多找你', '以后别害怕多提醒我', '以后别不敢多找我', '以后别对我太见外多提醒我', '以后别和我这么客气多提醒我', '以后别跟我腼腆多催我', '以后别对我生分多找我', '以后别跟我外道多提醒我', '以后别不愿多提醒我', '以后别对我老是这么客气多提醒我']
  for (const text of unseen) {
    more(text, t)
    more(comma(text), t)
  }
})

test('F12/R5 F10/F4 existing polite positives stay more and direct negatives stay less', t => {
  for (const text of ['以后别客气多提醒我', '以后别不好意思多提醒我', '以后不要不好意思多提醒我', '以后不用客气多提醒我', '以后别见外多提醒我', '以后别害羞多提醒我', '以后别拘束多提醒我', '以后别怕麻烦多提醒我', '以后别嫌麻烦多提醒我', '以后别客气多催我', '以后别不好意思多催我', '以后不要不好意思多催我', '以后别见外多催我', '以后别太客气多提醒我', '以后别太见外多提醒我']) {
    more(text, t)
    more(comma(text), t)
  }
  for (const body of ['别客气多找我', '别不好意思多找我', '不要不好意思多找我', '不用客气多找我', '别见外多找我', '别害羞多找我', '别拘束多找我', '不要害羞多找我', '不用见外多找我', '别太客气多找我', '不用不好意思多找我', '别太见外多找我', '不必见外多找我', '别怕麻烦多找我', '别嫌麻烦多找我', '不用拘谨多找我', '不要局促多找我']) {
    more('以后' + body, t)
    more('以后' + body.replace('多找我', '，多找我'), t)
  }
  for (const text of ['以后不要多提醒我', '以后别多催我', '以后不要多催我', '以后不用多催我', '以后别多找我', '以后不要多找我', '以后不用多找我', '以后别多找我聊天', '以后别老是提醒我', '以后别一直在打扰我', '以后别太频繁提醒我', '以后不要总是给我弹窗', '以后别再提醒我', '以后不要每次都多提醒我', '以后别动不动就多提醒我', '以后别老是发消息多提醒我', '以后不要每隔一会儿就提醒我']) less(text, t)
  for (const text of ['以后不要少提醒我', '以后不要少找我', '以后别少找我', '以后别不找我', '以后不要不找我', '以后别不再找我', '以后多提醒我', '以后多催我', '以后多找我']) more(text, t)
})

test('F12/R4 F7 25 rows and R5 F9 locative/time negatives remain nudge/less', t => {
  const f7 = ['以后不要每次都多提醒我', '以后别每次都多提醒我', '以后别每次都多催我', '以后不要每天都多提醒我', '以后别动不动就多提醒我', '以后不要每次都多找我', '以后别动不动就多催我', '以后不要总是这么早多提醒我', '以后别老是发消息多提醒我', '以后不要每次都提醒我', '以后别每次都提醒我', '以后别每次都催我', '以后别动不动就提醒我', '以后别动不动就催我', '以后别一直在提醒我', '以后不要老是在提醒我', '以后别一大早就提醒我', '以后不要老是这么早提醒我', '以后不要天天都提醒我', '以后不要每天都提醒我', '以后别老是发消息提醒我', '以后不要老是发消息提醒我', '以后不要每隔一会儿就提醒我', '以后别老是在打扰我', '以后不要总在提醒我']
  const f9 = ['以后别在周末多找我', '以后不要在晚上多找我', '以后别在我忙的时候多找我', '以后别周末多找我', '以后别晚上多找我', '以后别半夜多找我', '以后别在我忙的时候找我', '以后别在我休息的时候找我', '以后别在周末找我', '以后别在晚上找我', '以后别在半夜找我', '以后别在我不方便的时候找我', '以后别在我工作的时候找我', '以后别刚吃完饭就找我', '以后别下班就找我', '以后别才下班就找我']
  for (const text of f7) less(text, t)
  for (const text of f9) assertNeg(text, 'nudge', 'less', 2.5, t, false)
  for (const text of ['以后别在深夜多找我', '以后别在开会的时候多找我', '以后别刚躺下就找我', '以后别一回家就找我', '以后别在我不方便的时候多找我', '以后别晚上多提醒我', '以后别周末多催我', '以后别在我吃饭的时候多提醒我']) assertNeg(text, 'nudge', 'less', 2.5, t, false)
})

test('F12/R5 F11 gated topics stay any while true 工作中/上班中/休息中 predicates stay scoped', t => {
  for (const text of ['以后少提醒我工作中的事', '以后少提醒我工作中的烦恼', '以后少提醒我工作中遇到的困难', '以后少提醒我上班中的穿搭', '以后少提醒我休息中心的事', '以后少提醒我工作期间的安排']) less(text, t)
  for (const text of ['以后工作中别提醒我', '以后工作中尽量少提醒我', '以后上班中别提醒我', '以后上班期间请少提醒我']) assertNeg(text, 'nudge', 'less', 2.5, t, false)
  assert.equal(extract('以后工作中多提醒我', [], T)[0].scene, 'work')
  assert.equal(extract('以后休息中请多关心我', [], T)[0].scene, 'leisure')
})

test('F12/F1-F6 revocations/corrections/non-preference cancels remain intact', t => {
  for (const follow of ['取消安静模式', '撤销安静一点的设置', '以后取消安静模式']) {
    const ws = tmp(t)
    applyText(ws, '以后一直安静一点', T)
    const got = extract(follow, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, follow)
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
  for (const text of ['取消换题', '撤销换题', '别换题了，取消刚才那个问题', '我有点忙，取消今天的提醒吧']) {
    const ws = tmp(t)
    applyText(ws, '以后多问一点', T)
    assert.deepEqual(extract(text, pref.load(ws).items, T + 1000), [], text)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).mult, 0.6, text)
  }
  const ws = tmp(t)
  applyText(ws, '以后多问一点', T)
  for (const text of ['别问了，我换题', '先别追问了，我有点忙', '算了，别说了', '算了，别问了，我换题']) {
    assert.deepEqual(extract(text, pref.load(ws).items, T + 1000), [], text)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).mult, 0.6, text)
  }
  assert.equal(pref.allows(ws, 'question', T + 62 * DAY, { scene: 'any' }).level, 'more')
  for (const text of ['取消吧', '算了，当我没说过']) {
    const w2 = tmp(t)
    applyText(w2, '以后一直安静一点', T)
    const got = extract(text, pref.load(w2).items, T + 1000)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].action, 'reset', text)
    assert.equal(pref.apply(w2, got[0], { source: 'chat', now: T + 1000 }).committed, true, text)
    assert.equal(pref.allows(w2, 'proactive', T + 2000, { scene: 'any' }).level, 'normal', text)
  }
})
