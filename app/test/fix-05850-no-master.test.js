'use strict'
/**
 * 称呼扫除（0.58.5）。
 *
 * 主人 16:29 问「主动搭话为什么会有主人这样的话语，不会是默认固定语句的吧」：
 * 不是固定语句（chatter 无台词表，每句都是模型现场生成），「主人」是从系统提示词
 * 渗进去的——搭话提示词的聊天记录标签、看屏提示词、画像章节标题、自主活动事件文案
 * 全都管用户叫「主人」，模型照着说。而 PARTNER.md 记着「他让我叫他『镔』，不要叫
 * 『主人』——他希望我们是平等的」。
 * 修：源码提示词面 37 处 + 已写入的记忆文件 14 处全部改「他」。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

test('0.58.5 搭话提示词：聊天记录标签不再叫「主人：」', () => {
  const idx = R('src/main/companion/index.js')
  assert.ok(idx.includes("'他：'"), '最近对话标签要用「他：」')
  assert.ok(!idx.includes("'主人：'"), '不许再有「主人：」标签')
})

test('0.58.5 看屏提示词与事件文案不再叫「主人」', () => {
  const w = R('src/main/companion/watch.js')
  assert.ok(w.includes('想对他说的话'), 'WATCH_PROMPT 已改')
  assert.ok(!w.includes('想对主人说的话'))
  assert.ok(!/主人已经 \$\{e\.minutes\}/.test(w), 'away/afk/gone 事件模板已改')
  assert.ok(!w.includes('看看主人的屏幕'))
})

test('0.58.5 自主活动/好奇心/留白/自我层的提示词不再叫「主人」', () => {
  const au = R('src/main/companion/autonomy.js')
  assert.ok(!au.includes('已停止：主人回来了'))
  assert.ok(!au.includes('主人回来，'), 'journal 事件文案（会被【你此刻的处境】复读）')
  assert.ok(!R('src/main/companion/curiosity.js').includes('替主人操作电脑'))
  assert.ok(!R('src/main/companion/blankRound.js').includes('不碰主人的文件'))
  assert.ok(!R('src/main/companion/self.js').includes('主人点头的'))
})

test('0.58.5 写字场景与画像章节标题不再叫「主人」', () => {
  const sr = R('src/main/companion/stageRunner.js')
  assert.ok(!sr.includes('主人写的进展'), '写字场景 thinking 文案')
  assert.ok(!sr.includes('回应了主人的笔记'), '场景摘要（会进 journal 再被复读）')
  const pf = R('src/main/profile/index.js')
  assert.ok(pf.includes('# 他的电脑画像'))
  assert.ok(pf.includes('# 你了解的他'))
  assert.ok(pf.includes('# 她记下的他'))
  assert.ok(!pf.includes('你了解的主人'))
})

test('0.58.5 静态兜底：companion 各文件的字符串面不再新增「主人」', () => {
  // 只查字符串字面量常见的「主人」形态；注释里的保留（那是给开发者的）
  const files = ['watch.js', 'autonomy.js', 'curiosity.js', 'blankRound.js', 'self.js', 'stageRunner.js']
  for (const f of files) {
    const src = R('src/main/companion/' + f)
    // 模板串里以「主人」开头的句子（主人已经/主人回来/主人的/跟主人/替主人）
    const bad = src.match(/[`'"](.*?主人(已经|回来|的|：|身上|说过|电脑))/g) || []
    assert.deepEqual(bad, [], f + ' 里仍有面向模型的「主人」字符串: ' + bad.slice(0, 3).join(' / '))
  }
})
