'use strict'
/**
 * 0.66.5 两个修复的锁定：
 *
 * ① 称呼漏网补扫（11-15 09:17 实锤）：nudge 欢迎回来链的情境提示词还写着
 *    「主人刚刚回到电脑前」，LLM 照着喊「主人よ」→ 字幕「主人啊」。
 *    0.58.5 的静态兜底只扫 6 个文件，idleNudge.js / character.js 不在名单里。
 *    本测试把 companion 全目录 + character 的 prompt 面扫全。
 *
 * ② 字幕复读防护（同轮实锤）：字幕翻译 LLM 把整段译文输出两遍，气泡连读两遍。
 *    translateLine 出口接 dedupeRepeated（subtitle.js 纯函数）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')
const { dedupeRepeated } = require('../src/main/companion/subtitle')

test('0.66.5 nudge 欢迎回来提示词不再叫「主人」', () => {
  const s = R('src/main/companion/idleNudge.js')
  assert.ok(!s.includes('主人刚刚回到电脑前'), 'welcome 情境提示词已改「他」')
  assert.ok(s.includes('他刚刚回到电脑前'), '新文案在位')
  assert.ok(s.includes('不许叫「主人」'), '提示词带称呼红线')
})

test('0.66.5 autonomy 自语提示词不教模型喊主人', () => {
  const s = R('src/main/companion/autonomy.js')
  assert.ok(!s.includes('不招呼主人'), 'SOLI_PROMPT 已改「不招呼他」')
})

test('0.66.5 默认人格卡不指示叫「主人」', () => {
  const s = R('src/main/companion/character.js')
  assert.ok(!s.includes('称呼用户为「主人」'), 'DEFAULT_CHARACTER persona 已改')
})

test('0.66.5 index.js 三处 prompt 字符串不再叫「主人」', () => {
  const s = R('src/main/companion/index.js')
  assert.ok(!s.includes('你能真的看到主人的屏幕'), 'vision 提示词已改')
  assert.ok(!s.includes('主人当时不在电脑前'), 'proactive 历史标签已改')
  assert.ok(!s.includes('还没配主人 QQ 号'), 'qqReachPrompt 已改')
  assert.ok(!s.includes('已按主人要求全部退役'), 'qqReachPrompt 已改')
})

test('0.66.5 静态兜底扩展：companion 全目录 prompt 面不再新增「主人」', () => {
  // 与 0.58.5 兜底同口径，但名单扩到全 companion 目录 + profile；
  // 白名单：护栏（教她「不许叫主人」的字符串）与剥称呼正则合法持有这词。
  // 白名单：护栏（禁令本身要写出该词、剥称呼正则）合法持有「主人」。
  const allowPrefix = [
    '不要用「ご主人様',
    'ご主人様|御主人様|主人|マスター'
  ]
  const dir = path.resolve(__dirname, '..', 'src/main/companion')
  const bad = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.js')) continue
    const src = fs.readFileSync(path.join(dir, f), 'utf8')
    // 只查字符串面：行内非注释位置出现「主人+邻字」的模板/引号串
    const lines = src.split('\n')
    lines.forEach((line, i) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
      if (/^(log\(|if\s*\(.*\)\s*log\(|else\s+if\s*\(.*log\()/.test(trimmed)) return // 日志行不进 prompt
      if (/\blog\(\s*$|\{\s*log\(/.test(line) && !/noteNarration|noteSay|SOLI_PROMPT|PROMPTS|content:|persona|tag =|HINT/.test(line)) return // 行内 log(...) 尾串不进 prompt
      const m = line.match(/[`'"]([^`'"]*主人[^`'"]*)[`'"]/)
      if (!m) return
      if (allowPrefix.some((p) => m[1].startsWith(p)) || m[1].includes('不许叫「主人」')) return
      bad.push(f + ':' + (i + 1) + ' ' + m[1].slice(0, 30))
    })
  }
  assert.deepEqual(bad, [], 'companion 目录仍有面向模型的「主人」字符串: ' + bad.slice(0, 5).join(' / '))
})

test('0.66.5 dedupeRepeated：整段复读取前半', () => {
  const once = '主人啊，欢迎回来。让你等了整整485分钟，对不起哦……说不定我反而一直要向前看呢？'
  assert.equal(dedupeRepeated(once), once, '正常文本原样通过')
  const twice = once + once
  assert.equal(dedupeRepeated(twice), once, '两遍复读取前半')
  const twicePunct = once + '。' + once
  assert.equal(dedupeRepeated(twicePunct), once, '第二遍尾多标点也取前半')
  assert.equal(dedupeRepeated(''), '', '空串安全')
  assert.equal(dedupeRepeated('好的'), '好的', '短串（不足最小半段）不处理')
  assert.equal(dedupeRepeated('嗯嗯'), '嗯嗯', '叠词不误伤（短于 MIN_HALF）')
})
