'use strict'

/* H1.8: the four interaction surfaces use one polarity pass.  These cases
 * specifically guard the cross-surface reversals that the old per-scope regex
 * approach could not represent. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const pref = require('../src/main/companion/interactionPref')

const T = 1700000000000
const one = text => {
  const got = pref.extract(text, { items: [], now: T })
  assert.equal(got.length, 1, text)
  return got[0]
}

test('polite and obligation negatives resolve to more across nudge/question/greeting', () => {
  for (const [text, scope] of [
    ['以后别忘了跟我打招呼', 'greeting'],
    ['以后别害羞多跟我问好', 'greeting'],
    ['以后别客气多问问我', 'question'],
    ['平时别不好意思追问我', 'question'],
    ['以后不要少提醒我', 'nudge'],
    ['以后别不找我', 'nudge']
  ]) {
    const item = one(text)
    assert.equal(item.scope, scope, text)
    assert.equal(item.action, 'more', text)
  }
})

test('return-home speaking requests are greetings; ordinary proactive speech remains proactive', () => {
  for (const text of ['以后我回来的时候多跟我说说话', '以后我进门时多跟我打声招呼']) {
    const item = one(text)
    assert.equal(item.scope, 'greeting', text)
    assert.equal(item.action, 'more', text)
  }
  for (const text of ['平时主动搭话', '平时多自语一点', '以后多聊一点']) {
    const item = one(text)
    assert.equal(item.scope, 'proactive', text)
    assert.equal(item.action, 'more', text)
  }
})

test('direct negatives stay less and transient/reported/hypothetical text stays out', () => {
  for (const [text, scope] of [
    ['以后别跟我打招呼', 'greeting'],
    ['以后不要多问我', 'question'],
    ['以后别老是提醒我', 'nudge'],
    ['以后安静一点', 'proactive']
  ]) {
    const item = one(text)
    assert.equal(item.scope, scope, text)
    assert.equal(item.action, 'less', text)
  }
  for (const text of [
    '他说以后别忘了跟我打招呼',
    '如果以后别忘了跟我打招呼会怎样',
    '别问了，我换个话题'
  ]) assert.deepEqual(pref.extract(text, { items: [], now: T }), [], text)
})

test('obligation and quantity operators compose instead of treating every obligation as positive', () => {
  for (const [text, scope, action] of [
    ['以后不用记得跟我打招呼', 'greeting', 'less'],
    ['以后不必忘了跟我打招呼', 'greeting', 'more'],
    ['以后别忘了少问一点', 'question', 'less'],
    ['以后记得不要多提醒我', 'nudge', 'less'],
    ['以后不用记得多说一点', 'proactive', 'less'],
    ['以后别忘了不要少跟我打招呼', 'greeting', 'more'],
    ['以后别客气少问问我', 'question', 'less'],
    ['以后别害羞不要跟我打招呼', 'greeting', 'less'],
    ['以后不用不好意思少跟我说说话', 'proactive', 'less']
  ]) {
    const item = one(text)
    assert.deepEqual([item.scope, item.action], [scope, action], text)
  }
})

test('last correction wins in the same surface while other surfaces and scenes retain local polarity', () => {
  for (const [text, scope, action] of [
    ['以后别客气多问问我，不过还是少问我一点', 'question', 'less'],
    ['以后别忘了跟我打招呼，不对，不用每次跟我打招呼', 'greeting', 'less'],
    ['以后少提醒我，不对，多提醒我一点', 'nudge', 'more'],
    ['以后多说一点，不对，少一点', 'proactive', 'less']
  ]) {
    const item = one(text)
    assert.deepEqual([item.scope, item.action], [scope, action], text)
  }
  const mixed = pref.extract('以后别客气多问问我，但不用每次跟我打招呼，工作时少提醒我', { now: T })
  assert.deepEqual(mixed.map(i => [i.scope, i.action, i.scene]), [
    ['question', 'more', 'any'], ['greeting', 'less', 'any'], ['nudge', 'less', 'work']
  ])
  const scenes = pref.extract('以后工作时少提醒我，休息时多提醒我', { now: T })
  assert.deepEqual(scenes.map(i => [i.action, i.scene, i.retention]), [
    ['less', 'work', 'until-superseded'], ['more', 'leisure', 'until-superseded']
  ])
  assert.equal(one('以后别客气少问我工作中的事').scene, 'any')
  assert.equal(one('以后少提醒我休息中心的事').scene, 'any')
})

test('current stop cannot inherit a prior durable marker or change an existing durable preference', () => {
  const old = { ...one('以后多问一点'), id: 'existing', at: T }
  for (const text of ['其实先别问了', '刚才说的先别追问了，我有点忙', '算了，别说了', '现在安静一点']) {
    assert.deepEqual(pref.extract(text, { items: [old], now: T + 1 }), [], text)
  }
  const got = pref.extract('以后多问一点，不过现在别问了，先别跟我打招呼', { items: [old], now: T + 1 })
  assert.deepEqual(got.map(i => [i.scope, i.action]), [['question', 'more']])
  assert.equal(one('以后安静一点').action, 'less')
  assert.deepEqual(pref.extract('以后多说一点，算了当我没说过', { items: [old], now: T + 1 }), [], 'same-turn retraction cannot reset an unrelated stored preference')
  const question = one('以后少提醒我这个问题')
  assert.deepEqual([question.scope, question.action], ['nudge', 'less'], 'topic noun 问题 is not an independent question action')
})

test('real host writes final corrections and keeps temporary overlay plus durable baseline through reload/revocation', t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h18-pref-compose-'))
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = source.indexOf('function noteInteractionPreference (')
  const end = source.indexOf('\n}\n\nfunction noteOwnActivityIntent', start) + 2
  const host = { curWsDir: ws, require: id => id === './interactionPref' ? pref : require('../src/shared/memoryRevision.cjs') }
  vm.createContext(host)
  vm.runInContext(source.slice(start, end) + '\nthis.note = noteInteractionPreference', host)
  const receipt = host.note('以后别客气多问问我，不过还是少问我一点', ws)
  assert.equal(receipt.items.length, 1)
  assert.equal(receipt.items[0].receipt.committed, true)
  assert.equal(pref.load(ws).items.length, 1)
  assert.equal(pref.allows(ws, 'question', Date.now()).level, 'less')

  const layered = host.note('以后多说一点，不过最近每次工作时安静一点', ws)
  assert.equal(layered.items.length, 2)
  assert.ok(layered.items.every(i => i.receipt.committed))
  const now = Date.now()
  assert.equal(pref.allows(ws, 'proactive', now, { scene: 'work' }).level, 'less')
  assert.equal(pref.allows(ws, 'proactive', now, { scene: 'leisure' }).level, 'more')
  const reset = host.note('取消安静模式', ws)
  assert.equal(reset.items[0].item.retention, 'temporary')
  assert.equal(pref.allows(ws, 'proactive', now + 1, { scene: 'work' }).level, 'more')
  assert.equal(pref.allows(ws, 'proactive', now + pref.TTL_MS + 1, { scene: 'work' }).level, 'more')
})
