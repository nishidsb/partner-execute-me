'use strict'

/* H1.8: the four interaction surfaces use one polarity pass.  These cases
 * specifically guard the cross-surface reversals that the old per-scope regex
 * approach could not represent. */
const test = require('node:test')
const assert = require('node:assert/strict')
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

