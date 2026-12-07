'use strict'
/* 0.64.6 省略号硬闸 + 全角畸变标签：
 * 主人 11-14 20:20「…又出现了，这种能不能直接限制不能出现啊」——她的台词大量
 * 「……」（句首的像没睡醒、句中的全是拖腔），提示词教了多轮压不住（文风层第六节
 * 甚至明文鼓励过「省略号留着」），改为出口硬限制：
 *   speech.stripEllipsis 接入三条链路出口（主聊天 / 嘀咕 parseDecision / IM），
 *   文风层第六节同步改为「一个都不许写」。
 * 顺手修：【动作:acknowledge】全角畸变标签漏进聊天记录（旧正则只认半角 [action:]）。 */
const { test } = require('node:test')
const assert = require('node:assert')

const speech = require('../src/shared/speech')
const { stripEllipsis } = speech

test('stripEllipsis：句首/句号后直接删', () => {
  assert.equal(stripEllipsis('……順番が逆だよな'), '順番が逆だよな')
  assert.equal(stripEllipsis('……明日のページ、まだ白いままだ。'), '明日のページ、まだ白いままだ。')
  assert.equal(stripEllipsis('わかった。……というか、そっちこそ休みなんだ'), 'わかった。というか、そっちこそ休みなんだ')
})

test('stripEllipsis：句中按语言换停顿符', () => {
  assert.equal(stripEllipsis('うん……そうする'), 'うん、そうする')
  assert.equal(stripEllipsis('謝るほどでも……いや、謝ってくれるなら'), '謝るほどでも、いや、謝ってくれるなら')
  assert.equal(stripEllipsis('我……好吧，那就这样'), '我，好吧，那就这样')
})

test('stripEllipsis：行尾/行首多行都不留', () => {
  assert.equal(stripEllipsis('……順番が逆だよな\n……明日のページ、まだ白いままだ'), '順番が逆だよな\n明日のページ、まだ白いままだ')
  assert.equal(stripEllipsis('わりと雑に……\n次は気をつけて'), 'わりと雑に\n次は気をつけて')
})

test('stripEllipsis：代码块不动，无省略号原样返回', () => {
  const code = '这是说明\n```\nif (a) ... b\n```\n完了'
  assert.equal(stripEllipsis(code), code)
  assert.equal(stripEllipsis('うん、そうする'), 'うん、そうする')
  assert.equal(stripEllipsis(''), '')
})

test('chatter 嘀咕出口：parseDecision 每行过 stripEllipsis', () => {
  const chatter = require('../src/main/companion/chatter')
  const r = chatter.parseDecision('……順番が逆だよな、って今ごろ気づいた\n……明日のページ、まだ白いままだ。')
  assert.equal(r.silent, false)
  for (const line of r.lines) assert.ok(!/…|⋯|\.{3}/.test(line), '嘀咕行无省略号：' + line)
  assert.equal(r.lines[0], '順番が逆だよな、って今ごろ気づいた')
})

test('全角畸变标签：【动作:acknowledge】映射剥掉不漏进正文', () => {
  const { extractInlineAct } = require('../src/main/petBridge')
  const r = extractInlineAct('うん……そうする。【动作:acknowledge】ちょっと横になる')
  assert.ok(r.actions.includes('真诚回应'), 'actions 里有翻译后的中文词（0.64.7）：' + r.actions.join('/'))
  assert.ok(!r.text.includes('动作:'), '正文不残留标签：' + r.text)
})

test('文风层：第六节改为禁省略号（旧「留着」说法撤掉）', () => {
  const t = speech.buildSection({ lang: '' })
  assert.ok(t.includes('省略号（…、……、...）一个都不许写'), '红线在')
  assert.ok(!t.includes('语气词、省略号'), '旧鼓励说法已撤')
})
