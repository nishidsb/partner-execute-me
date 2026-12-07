'use strict'
/** 0.64.4 真实时间锚（镔 19:21「刚刚说了一句 6 小时相关的话」）：
 *  「隔って二時間経っても」四轮生成漂成「六時間」说出口——提示词没有任何真实的
 *  「过了多久」，模型在念头循环里随手编数越编越大。修法=①decide 注入真实锚
 *  ②DECIDE_BODY 硬规则 9 禁止继承/发明时长数字 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const chatter = require('../src/main/companion/chatter')

test('0.64.4 humanSpanOf: 毫秒→人口语时长', () => {
  assert.equal(chatter.humanSpanOf(45 * 1000), '不到一分钟')
  assert.equal(chatter.humanSpanOf(8 * 60000), '8 分钟')
  assert.equal(chatter.humanSpanOf(90 * 60000), '约 1.5 小时')
  assert.equal(chatter.humanSpanOf(1.45 * 3600000), '约 1.5 小时')
  assert.equal(chatter.humanSpanOf(30 * 3600000), '约 1.3 天')
  assert.equal(chatter.humanSpanOf(NaN), '不到一分钟')
})

test('0.64.4 timeAnchorOf: 在场/离开 + 上次聊天时长全部写实', () => {
  // 在场 + 90 分钟：锚里只有 90 分钟这一个数字
  const a = chatter.timeAnchorOf(90 * 60000, 'here')
  assert.match(a, /最近有本机交互证据/)
  assert.match(a, /约 1\.5 小时/)
  assert.match(a, /只能用上面的数字|绝不发明数字/)
  // 离开场景
  const b = chatter.timeAnchorOf(Infinity, 'away')
  assert.match(b, /位置未确认/)
  assert.match(b, /还没说过话/)
})

test('0.64.4 decide 提示词注入锚 + 硬规则 9（静态契约）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/chatter.js'), 'utf8')
  assert.match(src, /timeAnchorOf\(sinceTalk, whereNow\)/, 'decide 里计算真实锚')
  assert.match(src, /anchor \? \[\{ role: 'system', content: anchor \}/, '锚作为 system 块注入')
  assert.match(chatter.DECIDE_BODY, /9\. 具体的时长数字/, '硬规则 9 存在')
  assert.match(chatter.DECIDE_BODY, /不许继承/, '禁继承旧念头里的编数')
})
