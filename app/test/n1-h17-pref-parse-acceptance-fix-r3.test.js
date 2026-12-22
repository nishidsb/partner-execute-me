'use strict'
/**
 * H1.7-pref-parse-acceptance-fix-r3: third rework of interactionPref.extract.
 * F7 restores direct negated reminders/finding-me under arbitrary natural
 * adverbials (never dropped, never flipped to more by a 多 reminder inside a
 * negated request) while keeping unrelated polite negations + 多找我 = more.
 * F8 recognizes productive time expressions (期间/中/阶段/那会儿/了就/时间内)
 * as work/leisure without turning topic nouns into time. F1-F6 controls hold.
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-r3-'))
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
function assertLess (text, expectedScene, t) {
  const ws = tmp(t)
  const item = applyText(ws, text, T)
  assert.equal(item.scope, 'nudge', text)
  assert.equal(item.action, 'less', text)
  assert.equal(item.scene, expectedScene, text)
  assert.equal(item.retention, 'until-superseded', text)
  assert.equal(pref.load(ws).items[0].action, 'less', text)
  const scenes = expectedScene === 'any' ? ['any'] : ['work', 'leisure']
  for (const scene of scenes) {
    const a = pref.allows(ws, 'nudge', T + 1000, { scene })
    if (expectedScene === 'any' || scene === expectedScene) {
      assert.equal(a.level, 'less', text + ' @' + scene)
      assert.equal(a.mult, 2.5, text + ' @' + scene)
    } else {
      assert.equal(a.level, 'normal', text + ' @' + scene)
      assert.equal(a.mult, 1, text + ' @' + scene)
    }
  }
}
function assertMore (text, expectedScene, expectedScope, t) {
  const ws = tmp(t)
  const item = applyText(ws, text, T)
  assert.equal(item.scope, expectedScope, text)
  assert.equal(item.action, 'more', text)
  assert.equal(item.scene, expectedScene, text)
  assert.equal(item.retention, 'until-superseded', text)
  const scenes = expectedScene === 'any' ? ['any'] : ['work', 'leisure']
  for (const scene of scenes) {
    const a = pref.allows(ws, expectedScope, T + 1000, { scene })
    if (expectedScene === 'any' || scene === expectedScene) {
      assert.equal(a.level, 'more', text + ' @' + scene)
      assert.equal(a.mult, 0.6, text + ' @' + scene)
    } else {
      assert.equal(a.level, 'normal', text + ' @' + scene)
      assert.equal(a.mult, 1, text + ' @' + scene)
    }
  }
}

/* ---------------- F7: natural adverbials under direct negation ---------------- */

test('F7 R4 flipped nine and dropped sixteen all persist nudge/less any mult 2.5', t => {
  const flipped = [
    '以后不要每次都多提醒我', '以后别每次都多提醒我', '以后别每次都多催我', '以后不要每天都多提醒我',
    '以后别动不动就多提醒我', '以后不要每次都多找我', '以后别动不动就多催我',
    '以后不要总是这么早多提醒我', '以后别老是发消息多提醒我'
  ]
  const dropped = [
    '以后不要每次都提醒我', '以后别每次都提醒我', '以后别每次都催我', '以后别动不动就提醒我', '以后别动不动就催我',
    '以后别一直在提醒我', '以后不要老是在提醒我', '以后别一大早就提醒我', '以后不要老是这么早提醒我',
    '以后不要天天都提醒我', '以后不要每天都提醒我', '以后别老是发消息提醒我', '以后不要老是发消息提醒我',
    '以后不要每隔一会儿就提醒我', '以后别老是在打扰我', '以后不要总在提醒我'
  ]
  for (const text of flipped.concat(dropped)) assertLess(text, 'any', t)
})

test('F7 self-chosen unseen natural adverbials with 提醒/催我/找我/弹窗/打扰 all stay less', t => {
  const unseen = [
    '以后别一有空就提醒我', '以后不要一无聊就找我', '以后别闲着没事就催我', '以后不要动不动就给我弹窗',
    '以后别老是发消息催我', '以后不要每次都来提醒我', '以后别老是在我忙的时候打扰我', '以后不要总是这么晚还提醒我',
    '以后别时不时就多提醒我', '以后不要常常多催我', '以后别隔三差五就提醒我', '以后别一天到晚多找我',
    '以后不要老是来找我', '以后别老是发消息多找我', '以后不要总是这么晚还多找我', '以后不要一有机会就多找我',
    '以后别动不动就多找我', '以后不要每天多找我', '以后别隔三差五就催我', '以后不要时不时就催我'
  ]
  for (const text of unseen) assertLess(text, 'any', t)
})

test('F7 direct negatives, double negation and positive more controls keep direction', t => {
  for (const text of ['以后别多找我', '以后不要多找我', '以后不用多找我', '以后别多找我聊天', '以后不要多提醒我', '以后别多催我', '以后不要多催我', '以后不用多催我', '以后别老是提醒我', '以后别一直打扰我', '以后别太频繁提醒我', '以后不要总是给我弹窗', '以后别老是来提醒我', '以后不要再提醒我']) assertLess(text, 'any', t)
  for (const text of ['以后不要少提醒我', '以后不要少找我', '以后别少找我', '以后别不找我', '以后不要不找我', '以后别不再找我', '以后多提醒我', '以后多催我', '以后多找我']) assertMore(text, 'any', 'nudge', t)
  assertMore('以后工作时多提醒我', 'work', 'nudge', t)
})

/* ---------------- F4: unrelated polite negation + positive 多找我 ---------------- */

test('F4 all named/unseen polite negations before positive 多找我 stay more with or without comma', t => {
  const bodies = ['别客气多找我', '别不好意思多找我', '不要不好意思多找我', '不用客气多找我', '别见外多找我', '别害羞多找我', '别拘束多找我', '不要害羞多找我', '不用见外多找我', '别太客气多找我', '不用不好意思多找我', '别太见外多找我', '不必见外多找我', '别怕麻烦多找我', '别嫌麻烦多找我', '不用拘谨多找我', '不要局促多找我']
  for (const body of bodies) {
    assertMore('以后' + body, 'any', 'nudge', t)
    assertMore('以后' + body.replace('多找我', '，多找我'), 'any', 'nudge', t)
  }
})

/* ---------------- F8: productive time expressions vs topic nouns ---------------- */

test('F8 R4 named/unseen work-time expressions extract work with only work active', t => {
  const less = ['以后上班期间别提醒我', '以后工作期间别提醒我', '以后工作中别提醒我', '以后工作中少提醒我', '以后上班中别提醒我', '以后上班阶段别提醒我', '以后工作阶段别提醒我', '以后上班那会儿别提醒我', '以后工作那会儿别提醒我', '以后上班了就少提醒我', '以后上班了就别提醒我', '以后工作时间内别提醒我', '以后上班期间请少提醒我', '以后工作中尽量少提醒我', '以后上班啦就别提醒我']
  for (const text of less) assertLess(text, 'work', t)
  assertMore('以后上班期间多提醒我', 'work', 'nudge', t)
  assertMore('以后工作中多提醒我', 'work', 'nudge', t)
})

test('F8 R4 named/unseen leisure-time expressions extract leisure with only leisure active', t => {
  const less = ['以后休息期间别提醒我', '以后休息中别提醒我', '以后休息阶段别提醒我', '以后休息那会儿别提醒我', '以后休息时间内别提醒我', '以后休息期间最好别打扰我', '以后休息时间内请少提醒我', '以后休息啦就别提醒我']
  for (const text of less) assertLess(text, 'leisure', t)
  assertMore('以后休息期间多提醒我', 'leisure', 'nudge', t)
  assertMore('以后休息那会儿多提醒我', 'leisure', 'nudge', t)
})

test('F8 ambiguous 后 remains conservative any while prior bare time adverbials keep working', t => {
  for (const text of ['以后上班后别提醒我', '以后工作后就少提醒我']) {
    const got = extract(text, [], T)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].action, 'less', text)
    assert.equal(got[0].scene, 'any', text)
    assert.equal(pref.sceneFromText(text), 'any', text)
  }
  for (const text of ['以后上班别提醒我', '以后工作别提醒我', '以后工作时别提醒我', '以后上班时别提醒我', '以后上班的时候别提醒我', '以后工作时间别提醒我', '以后工作的时候别提醒我', '以后上班别提醒我工作的事', '以后上班少提醒我', '以后上班，别提醒我', '以后上班尽量少提醒我', '以后工作最好别再提醒我']) assertLess(text, 'work', t)
  for (const text of ['以后休息别提醒我', '以后休息时别提醒我', '以后休息的时候别提醒我', '以后休息时间别提醒我', '以后下班别提醒我', '以后周末别提醒我', '以后放假别提醒我', '以后睡前别提醒我', '以后休息别提醒我工作的事', '以后休息时别提醒我工作的事', '以后周末别提醒我工作的事', '以后休息请少提醒我']) assertLess(text, 'leisure', t)
  assertMore('以后工作多提醒我', 'work', 'nudge', t)
  assertMore('以后休息多提醒我', 'leisure', 'nudge', t)
})

test('F8/F5 all listed and unseen topic nouns remain any after time-suffix expansion', t => {
  const questionTopics = ['工作进展', '工作情况', '工作安排', '工作计划', '工作任务', '工作烦恼', '工作累不累', '工作进度', '工作待遇', '工作环境', '工作体验', '工作情绪', '工作趣事', '工作瓶颈', '工作成就感', '休息够不够', '休息够不够久']
  for (const topic of questionTopics) {
    const text = '以后少问我' + topic
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'question', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    for (const scene of ['work', 'leisure']) {
      const a = pref.allows(ws, 'question', T + 1000, { scene })
      assert.equal(a.level, 'less', text + ' @' + scene)
      assert.equal(a.mult, 2.5, text + ' @' + scene)
    }
  }
  const nudgeTopics = ['工作太累的事', '工作不顺心的事', '工作流的事', '工作台的事', '工作邮箱的事', '工作笔记的事', '工作待遇问题的事', '工作创意的事', '上班路上堵车的事', '上班迟到的事', '上班路程的事', '上班穿搭的事', '上班通勤的事', '上班距离的事', '休息不足的事', '休息不好的事', '休息室的事', '休息质量的事', '休息习惯的事']
  for (const topic of nudgeTopics) {
    const text = '以后少提醒我' + topic
    const ws = tmp(t)
    const item = applyText(ws, text, T)
    assert.equal(item.scope, 'nudge', text)
    assert.equal(item.action, 'less', text)
    assert.equal(item.scene, 'any', text)
    for (const scene of ['work', 'leisure']) {
      const a = pref.allows(ws, 'nudge', T + 1000, { scene })
      assert.equal(a.level, 'less', text + ' @' + scene)
      assert.equal(a.mult, 2.5, text + ' @' + scene)
    }
  }
  for (const text of ['以后少问我工作的事', '以后少提醒我工作的事', '以后少提醒我工作上的事', '以后少提醒我工作方面的事', '以后少提醒我工作相关的事', '以后少提醒我工作内容的事']) {
    const got = extract(text, [], T)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].action, 'less', text)
    assert.equal(got[0].scene, 'any', text)
  }
})

/* ---------------- F1, F2, F6 key controls ---------------- */

test('F1/F2/F6 previously accepted revocations, corrections and guards remain intact', t => {
  for (const follow of ['取消安静模式', '撤销安静一点的设置', '以后取消安静模式']) {
    const ws = tmp(t)
    applyText(ws, '以后一直安静一点', T)
    const got = extract(follow, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, follow)
    assert.equal(got[0].scope, 'proactive', follow)
    assert.equal(got[0].action, 'reset', follow)
    assert.equal(got[0].retention, 'until-superseded', follow)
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
    const a = pref.allows(ws, 'question', T + 2000, { scene: 'any' })
    assert.equal(a.level, 'more', text)
    assert.equal(a.mult, 0.6, text)
  }
  const wsQuiet = tmp(t)
  applyText(wsQuiet, '以后一直安静一点', T)
  for (const text of ['别取消安静模式', '不要取消安静模式', '先别取消安静模式', '别急着取消安静模式', '不用取消安静模式', '算了，别说了']) {
    assert.deepEqual(extract(text, pref.load(wsQuiet).items, T + 1000), [], text)
    assert.equal(pref.allows(wsQuiet, 'proactive', T + 2000, { scene: 'any' }).level, 'less', text)
  }
  const wsQ = tmp(t)
  applyText(wsQ, '以后多问一点', T)
  for (const text of ['别问了，我换题', '先别追问了，我有点忙', '算了，别问了，我换题']) {
    assert.deepEqual(extract(text, pref.load(wsQ).items, T + 1000), [], text)
    assert.equal(pref.allows(wsQ, 'question', T + 2000, { scene: 'any' }).mult, 0.6, text)
  }
  assert.equal(pref.allows(wsQ, 'question', T + 62 * DAY, { scene: 'any' }).level, 'more')
  assert.deepEqual(extract('他说取消安静模式', pref.load(wsQuiet).items, T + 2), [])
  assert.deepEqual(extract('如果我说取消安静模式会怎样', pref.load(wsQuiet).items, T + 3), [])
  for (const text of ['取消吧', '算了，当我没说过']) {
    const ws = tmp(t)
    applyText(ws, '以后一直安静一点', T)
    const got = extract(text, pref.load(ws).items, T + 1000)
    assert.equal(got.length, 1, text)
    assert.equal(got[0].action, 'reset', text)
    assert.equal(pref.apply(ws, got[0], { source: 'chat', now: T + 1000 }).committed, true, text)
    assert.equal(pref.allows(ws, 'proactive', T + 2000, { scene: 'any' }).level, 'normal', text)
  }
})
