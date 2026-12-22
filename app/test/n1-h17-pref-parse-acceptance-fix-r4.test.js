'use strict'
/**
 * H1.7-pref-parse-acceptance-fix-r4: fourth rework of interactionPref.extract.
 * F9 "找我" negative requests with arbitrary locative/time/conditional
 * adverbials must be nudge/less (never dropped or flipped to more by 多找我).
 * F10 unrelated polite/concern predicates before positive 多提醒/多催我/多找我
 * must be nudge/more; only direct negation of the action is less. F11 gated
 * 中/期间/阶段/那会儿 suffix only counts as time when followed by a preference
 * predicate, never inside topic nouns such as 工作中的事. F1-F8 controls hold.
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-r4-'))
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
function assertNeg (text, expectedScene, scope, action, mult, t, exactScene) {
  const ws = tmp(t)
  const item = applyText(ws, text, T)
  assert.equal(item.scope, scope, text)
  assert.equal(item.action, action, text)
  assert.equal(item.retention, 'until-superseded', text)
  if (exactScene) assert.equal(item.scene, expectedScene, text)
  if (!exactScene && expectedScene === 'any') {
    const own = pref.allows(ws, scope, T + 1000, { scene: item.scene || 'any' })
    assert.equal(own.level, action, text + ' @own-scene ' + item.scene)
    assert.equal(own.mult, mult, text + ' @own-scene ' + item.scene)
    return item
  }
  const scenes = expectedScene === 'any' ? ['any'] : ['work', 'leisure']
  for (const scene of scenes) {
    const activeScene = exactScene ? scene === expectedScene : (expectedScene === 'any' || scene === expectedScene)
    const a = pref.allows(ws, scope, T + 1000, { scene })
    if (activeScene) {
      assert.equal(a.level, action, text + ' @' + scene)
      assert.equal(a.mult, mult, text + ' @' + scene)
    } else if (scene !== 'any') {
      assert.equal(a.level, 'normal', text + ' @' + scene)
      assert.equal(a.mult, 1, text + ' @' + scene)
    }
  }
  return item
}
const lessAny = (text, t) => assertNeg(text, 'any', 'nudge', 'less', 2.5, t, true)
const moreAny = (text, t) => assertNeg(text, 'any', 'nudge', 'more', 0.6, t, true)

/* ---------------- F9: arbitrary locative/time adverbials before (多)找我 ---------------- */

test('F9 R5 flipped six and dropped ten all persist nudge/less committed with own-scene mult 2.5', t => {
  const flipped = ['以后别在周末多找我', '以后不要在晚上多找我', '以后别在我忙的时候多找我', '以后别周末多找我', '以后别晚上多找我', '以后别半夜多找我']
  const dropped = ['以后别在我忙的时候找我', '以后别在我休息的时候找我', '以后别在周末找我', '以后别在晚上找我', '以后别在半夜找我', '以后别在我不方便的时候找我', '以后别在我工作的时候找我', '以后别刚吃完饭就找我', '以后别下班就找我', '以后别才下班就找我']
  for (const text of flipped.concat(dropped)) {
    const item = assertNeg(text, 'any', 'nudge', 'less', 2.5, t, false)
    assert.ok(item.scene, text)
  }
})

test('F9/F10 self-chosen unseen locative/time/conditional adverbials with 多?找我 or 多提醒 all less', t => {
  const unseen = [
    '以后别在深夜多找我', '以后别在开会的时候多找我', '以后别在吃饭的时候找我', '以后别一大早就多找我',
    '以后别在我不方便的时候多找我', '以后别刚躺下就找我', '以后别一回家就找我', '以后别周末多催我',
    '以后别晚上多提醒我', '以后别在深夜多提醒我', '以后别在我休息的时候多提醒我', '以后别在我吃饭的时候多提醒我',
    '以后别在周末多催我', '以后别在晚上多提醒我', '以后别刚下班就多打扰我', '以后别在我开会的时候多找我',
    '以后别趁我睡觉的时候多找我', '以后别在看电视的时候多提醒我'
  ]
  for (const text of unseen) assertNeg(text, 'any', 'nudge', 'less', 2.5, t, false)
})

/* ---------------- F10: polite/concern negation before positive 多+object ---------------- */

test('F10 R5 fifteen polite positives before 多提醒/多催我 all more committed 0.6 with and without comma', t => {
  const named = ['以后别客气多提醒我', '以后别不好意思多提醒我', '以后不要不好意思多提醒我', '以后不用客气多提醒我', '以后别见外多提醒我', '以后别害羞多提醒我', '以后别拘束多提醒我', '以后别怕麻烦多提醒我', '以后别嫌麻烦多提醒我', '以后别客气多催我', '以后别不好意思多催我', '以后不要不好意思多催我', '以后别见外多催我', '以后别太客气多提醒我', '以后别太见外多提醒我']
  for (const text of named) {
    moreAny(text, t)
    moreAny(text.replace(/(多提醒我|多催我)$/, '，$1'), t)
  }
})

test('F10/F4 unseen polite predicates + 多提醒/多催我/多找我 all more; existing 17 polite +多找我 hold', t => {
  const unseen = ['以后别局促多提醒我', '以后别局促多催我', '以后别局促多找我', '以后别拘谨多提醒我', '以后别拘谨多催我', '以后不用害羞多提醒我', '以后不用害羞多催我', '以后不用怕麻烦多提醒我', '以后不要嫌麻烦多提醒我', '以后不要嫌麻烦多催我', '以后别太拘束多提醒我', '以后别太拘束多找我', '以后别老是这么客气多提醒我', '以后不要总是这么见外多催我', '以后不用太怕麻烦多提醒我', '以后别这么局促多找我']
  for (const text of unseen) {
    moreAny(text, t)
    moreAny(text.replace(/(多提醒我|多催我|多找我)$/, '，$1'), t)
  }
  const bodies = ['别客气多找我', '别不好意思多找我', '不要不好意思多找我', '不用客气多找我', '别见外多找我', '别害羞多找我', '别拘束多找我', '不要害羞多找我', '不用见外多找我', '别太客气多找我', '不用不好意思多找我', '别太见外多找我', '不必见外多找我', '别怕麻烦多找我', '别嫌麻烦多找我', '不用拘谨多找我', '不要局促多找我']
  for (const body of bodies) {
    moreAny('以后' + body, t)
    moreAny('以后' + body.replace('多找我', '，多找我'), t)
  }
})

test('F10/F7 true direct negatives including all 25 R4 F7 rows stay nudge/less any 2.5', t => {
  const r4 = ['以后不要每次都多提醒我', '以后别每次都多提醒我', '以后别每次都多催我', '以后不要每天都多提醒我', '以后别动不动就多提醒我', '以后不要每次都多找我', '以后别动不动就多催我', '以后不要总是这么早多提醒我', '以后别老是发消息多提醒我', '以后不要每次都提醒我', '以后别每次都提醒我', '以后别每次都催我', '以后别动不动就提醒我', '以后别动不动就催我', '以后别一直在提醒我', '以后不要老是在提醒我', '以后别一大早就提醒我', '以后不要老是这么早提醒我', '以后不要天天都提醒我', '以后不要每天都提醒我', '以后别老是发消息提醒我', '以后不要老是发消息提醒我', '以后不要每隔一会儿就提醒我', '以后别老是在打扰我', '以后不要总在提醒我']
  const direct = ['以后不要多提醒我', '以后别多催我', '以后不要多催我', '以后不用多催我', '以后别老是提醒我', '以后别一直在打扰我', '以后别太频繁提醒我', '以后不要总是给我弹窗', '以后别老是来提醒我', '以后不要再提醒我', '以后别多找我', '以后不要多找我', '以后不用多找我', '以后别多找我聊天', '以后不要多提醒我', '以后别一直打扰我']
  for (const text of r4.concat(direct)) lessAny(text, t)
})

test('F10/F1-F4 double negation and positive more controls remain more', t => {
  for (const text of ['以后不要少提醒我', '以后不要少找我', '以后别少找我', '以后别不找我', '以后不要不找我', '以后别不再找我', '以后多提醒我', '以后多催我', '以后多找我']) moreAny(text, t)
  assertNeg('以后工作时多提醒我', 'work', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后别客气多提醒我', 'any', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后不要不好意思多催我', 'any', 'nudge', 'more', 0.6, t, true)
})

/* ---------------- F11: gated time suffix vs topic nouns ---------------- */

test('F11 all R5/unseen 工作中/上班中/休息中 topic phrases remain scene any and both-scene less 2.5', t => {
  const topics = ['以后少提醒我工作中的事', '以后少提醒我工作中的烦恼', '以后少提醒我工作中的压力', '以后少提醒我工作中的困难', '以后少提醒我工作中遇到的困难', '以后少提醒我工作中的人际关系', '以后少提醒我工作中的心态问题', '以后少提醒我工作中的穿搭', '以后少提醒我上班中遇到的麻烦', '以后少提醒我上班中的穿搭', '以后少提醒我休息中心的事', '以后少提醒我工作中的趣事', '以后少提醒我工作中的委屈', '以后少提醒我工作中的成就', '以后少提醒我上班中的烦恼', '以后少提醒我上班中的压力', '以后少提醒我休息中的安排', '以后少提醒我工作期间的安排', '以后少提醒我休息期间的安排', '以后少提醒我上班那会儿的事']
  for (const text of topics) lessAny(text, t)
  for (const text of ['以后少提醒我工作里的事', '以后少提醒我工作上的事', '以后少提醒我工作方面的事', '以后少提醒我工作相关的事', '以后少提醒我工作内容的事', '以后少提醒我工作进展', '以后少提醒我工作情况', '以后少提醒我休息质量的事']) lessAny(text, t)
})

test('F11 true gated time adverbials and all R4 F8/F5 time controls keep work/leisure scope', t => {
  const workLess = ['以后工作中别提醒我', '以后工作中少提醒我', '以后工作中尽量少提醒我', '以后工作中千万别提醒我', '以后上班中别提醒我', '以后上班期间别提醒我', '以后工作期间别提醒我', '以后上班阶段别提醒我', '以后工作阶段别提醒我', '以后上班那会儿别提醒我', '以后工作那会儿别提醒我', '以后上班了就少提醒我', '以后上班了就别提醒我', '以后工作了就少提醒我', '以后上班啦就别提醒我', '以后工作时间内别提醒我', '以后上班期间请少提醒我']
  for (const text of workLess) assertNeg(text, 'work', 'nudge', 'less', 2.5, t, true)
  assertNeg('以后工作中多提醒我', 'work', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后工作那会儿多提醒我', 'work', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后上班期间多提醒我', 'work', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后工作多提醒我', 'work', 'nudge', 'more', 0.6, t, true)
  const leisureLess = ['以后休息中别提醒我', '以后休息期间别提醒我', '以后休息阶段别提醒我', '以后休息那会儿别提醒我', '以后休息时间内别提醒我', '以后休息期间最好别打扰我', '以后休息啦就别提醒我', '以后休息了就别提醒我', '以后休息中尽量少打扰我', '以后休息那会儿少打扰我']
  for (const text of leisureLess) assertNeg(text, 'leisure', 'nudge', 'less', 2.5, t, true)
  assertNeg('以后休息期间多提醒我', 'leisure', 'nudge', 'more', 0.6, t, true)
  assertNeg('以后休息中请多关心我', 'leisure', 'question', 'more', 0.6, t, true)
  assertNeg('以后休息多提醒我', 'leisure', 'nudge', 'more', 0.6, t, true)
  for (const text of ['以后上班别提醒我', '以后工作别提醒我', '以后工作时别提醒我', '以后上班时别提醒我', '以后上班的时候别提醒我', '以后上班少提醒我', '以后上班，别提醒我', '以后上班尽量少提醒我', '以后工作最好别再提醒我']) assertNeg(text, 'work', 'nudge', 'less', 2.5, t, true)
  for (const text of ['以后休息别提醒我', '以后休息时别提醒我', '以后休息的时候别提醒我', '以后下班别提醒我', '以后周末别提醒我', '以后放假别提醒我', '以后睡前别提醒我', '以后休息请少提醒我']) assertNeg(text, 'leisure', 'nudge', 'less', 2.5, t, true)
  for (const text of ['以后上班后别提醒我', '以后工作后就少提醒我']) {
    const item = assertNeg(text, 'any', 'nudge', 'less', 2.5, t, true)
    assert.equal(item.scene, 'any', text)
  }
})

/* ---------------- F1/F2/F6 key controls ---------------- */

test('F1/F2/F6 revocations, corrections, non-preference cancels and guards remain intact', t => {
  for (const follow of ['取消安静模式', '撤销安静一点的设置', '以后取消安静模式']) {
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
  for (const text of ['取消换题', '撤销换题', '别换题了，取消刚才那个问题', '我有点忙，取消今天的提醒吧']) {
    const ws = tmp(t)
    applyText(ws, '以后多问一点', T)
    assert.deepEqual(extract(text, pref.load(ws).items, T + 1000), [], text)
    assert.equal(pref.allows(ws, 'question', T + 2000, { scene: 'any' }).mult, 0.6, text)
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
