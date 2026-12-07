'use strict'
/**
 * 0.54.9 「我明明在说话，她却欢迎我回来」修复批次的静态接线护栏。
 *
 * 实锤（11-12 傍晚 main.log）：
 *   16:35:11 [assistant] 回复语言=ja（他聊的第一轮）
 *   16:36:20 [assistant] 回复语言=ja（第二轮）
 *   16:36:31 [nudge] 欢迎回来（离开 103 分钟）
 *   16:39:47 [inner] 被晾了（第 1 次，他人在电脑前没接话）
 *   16:40:11 [snub] ……返事、ないな。まあいいか。
 *
 * 根因不是「本地模型慢」，是 presence.classify 只认键鼠 idle——
 * 注释写着「here 人在（刚有输入 / 刚说过话）」，说话这条证据却没接进判定。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

test('0.54.9 presence 接线：classify 收第三参「距最后一条消息」，口头离开仍优先', () => {
  const src = R('src/main/companion/presence.js')
  assert.ok(src.includes('const TALK_MS = 5 * 60 * 1000'), '对话在座窗口常量在')
  assert.ok(src.includes('function classify (idleMs, declaredAway, talkedMs'), 'classify 收对话证据（0.54.10 起后面还追加了 inUse）')
  assert.ok(src.includes("if (declaredAway) return 'gone'"), '口头宣告离开优先级不变')
  const body = src.slice(src.indexOf('function classify'), src.indexOf('function createPresence'))
  const away = body.indexOf('talked >= 0 && talked < TALK_MS')
  const gone = body.indexOf('t >= GONE_MS')
  assert.ok(away !== -1 && gone !== -1 && away < gone, '对话证据要盖过 idle 的 gone 判定')
  assert.ok(src.includes('classify(idle, declaredAway, lastUserAt ? t - lastUserAt : -1'), 'get() 真把 lastUserAt 递进去（0.54.10 起后面还跟了 using）')
  assert.ok(src.includes('TALK_MS,'), '导出给测试与上层用')
})

test('0.83.0 欢迎回来让位「刚说过话」：判定收进 expression.decide（单一入口）', () => {
  const src = R('src/main/companion/index.js')
  assert.ok(src.includes('const TALK_EXCL_MS = 5 * 60 * 1000'), '让位窗口常量在')
  assert.ok(src.includes('talkExclMs: TALK_EXCL_MS'), '窗口传给统一裁决')
  assert.ok(src.includes('getPresence().get().lastUserAt'), '对话时间来自 presence（单一真源）')
  const ex = R('src/main/companion/expression.js')
  assert.ok(ex.includes("return { ok: false, why: 'just-talked' }"), '判定在决策层')
  assert.equal((ex.match(/just-talked/g) || []).length, 1, '不许在两个地方各判一次')
})

test('0.81.0 欢迎回来不进等待清算：迎宾由 kind 直接豁免，且意图判定也判 tell', () => {
  const src = R('src/main/companion/index.js')
  // 0.81.0 起登记等待只有一个入口：先说意图，只有 ask 才入队
  assert.ok(src.includes("const intent = (() => { try { return inner.speechIntent(t, kind) } catch { return 'tell' } })()"), '意图判定走 inner.speechIntent（单一权威）')
  assert.ok(src.includes("if (kind !== 'welcome') {"), 'welcome 仍然整段跳过入账/等待')
  assert.ok(src.includes("if (intent === 'ask' && kind !== 'ask-nudge') inner.noteSayTimeout(t, { intent, kind,"), '只有提问才登记等待（0.98.6：催促台词本身不再入队，防无限链）')
  assert.ok(src.includes("petProof(t, r, waitingScope)"), '等待使用本轮实际出口回执和预先捕获的作用域')
  const innerSrc = R('src/main/companion/inner.js')
  assert.ok(innerSrc.includes("new Set(['welcome', 'study', 'alarm', 'dream', 'narration'])"), 'welcome 在「无需回应」名单里')
})

test('0.81.0 被晾嘀咕链已下架：不索取回应、不补演过期情绪', () => {
  const src = R('src/main/companion/index.js')
  assert.ok(!/const SNUB_FALLBACK\s*=/.test(src), '兜底台词池已删')
  assert.ok(!src.includes('async function snubLine'), 'LLM 现生成嘀咕已删')
  assert.ok(!src.includes('async function onSnubbed'), '嘀咕回调已删')
  assert.ok(!src.includes('onSnubbed: (text, streak)'), 'inner 的 ctx 回调接线已删')
  assert.ok(src.includes('0.81.0 阶段 1：冷落嘀咕链已删除'), '删除处留了理由注释')
})
