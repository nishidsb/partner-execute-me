'use strict'
/**
 * 0.62.1 时间流逝（他 11-13 反馈「项目的时间不会自然流逝，只有在需要的时候才会读取时间」）：
 * - dayflow.flowBlockOf：距上次做事/写手记/说话的真实间隔 → 人话块；
 *   锚点全是真实落盘时间戳（手记时间头/last-chat.json/autonomy lastAt），绝不编造。
 * - 注入点：autonomy 两轨（runSpace/runFree）+ stageRunner 写手记（此前连「现在几点」都没有）
 *   + chatter 嘀咕 + 主信封（skipChat 防与 gapBlockOf 重复）。
 * - 顺修 0.59.0 真 bug：recallHint 里 curWsDir() 当函数调用（实为字符串），
 *   每次 TypeError 被 try 吞 → 主动回忆上线以来从未生效。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dayflow = require('../src/main/companion/dayflow')

function mkWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flow-'))
}

test('flowBlockOf：没有锚点=空串，不注入', () => {
  const ws = mkWs()
  assert.equal(dayflow.flowBlockOf(ws, Date.now()), '', '什么记录都没有时不出块')
})

test('flowBlockOf：手记 3 天前 → 带「天前」与锚点时间戳', () => {
  const ws = mkWs()
  const herSpace = path.join(ws, 'her-space')
  fs.mkdirSync(herSpace, { recursive: true })
  const d = new Date(Date.now() - 3 * 86400e3)
  const p2 = (n) => String(n).padStart(2, '0')
  const head = '## ' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
  fs.writeFileSync(path.join(herSpace, '小屏幕手记.md'), head + '\n\n写点什么\n', 'utf8')
  const block = dayflow.flowBlockOf(ws, Date.now(), { skipChat: true })
  assert.ok(block.includes('时间流逝'), '有块')
  assert.ok(/上次写手记是\d+ 天前/.test(block), '带人话间隔：' + block)
  assert.ok(block.includes('别生硬报数字'), '有措辞约束')
})

test('flowBlockOf：lastActAt 与聊天线（≥4h）各自成行；skipChat 去掉聊天行', () => {
  const ws = mkWs()
  const actAt = Date.now() - 2 * 3600e3
  const chatAt = Date.now() - 5 * 3600e3
  dayflow.saveLast(ws, { text: '在做资料分析', at: chatAt, day: 'x' })
  const full = dayflow.flowBlockOf(ws, Date.now(), { lastActAt: actAt })
  assert.ok(/上次自己做事是2 个小时前/.test(full), '做事行：' + full)
  assert.ok(/上次和他说话是5 个小时前/.test(full), '聊天行')
  const skip = dayflow.flowBlockOf(ws, Date.now(), { lastActAt: actAt, skipChat: true })
  assert.ok(!skip.includes('上次和他说话'), 'skipChat 不重复聊天线')
  assert.ok(skip.includes('上次自己做事'), '做事行保留')
})

test('flowBlockOf：30 分钟内的锚点不出（时间感由在场上下文自己给）', () => {
  const ws = mkWs()
  const block = dayflow.flowBlockOf(ws, Date.now(), { lastActAt: Date.now() - 10 * 60e3 })
  assert.equal(block, '', '刚做过事不需要宣告')
})

test('静态锁：四条链路全部接上 + recallHint 字符串修复', () => {
  const R = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8')
  const auto = R('companion/autonomy.js')
  assert.ok((auto.match(/flowBlock: flowLine/g) || []).length === 2, 'runSpace 与 runFree 两个调用点都传')
  assert.ok((auto.match(/\.\.\.\(flowBlock \? \[flowBlock\] : \[\]\)/g) || []).length === 2, '两处 sys 都展开')
  const stage = R('companion/stageRunner.js')
  assert.ok(stage.includes("require('./dayflow')"), '写手记引入 dayflow')
  assert.ok(stage.includes('dayflow.nowBlockOf(Date.now())') && stage.includes('dayflow.flowBlockOf(ws'), '手记 prompt 带当前时间+流逝')
  const chat = R('companion/chatter.js')
  assert.ok(chat.includes('const flow = deps.flow') && chat.includes('flowLine'), '嘀咕链路接入')
  const idx = R('companion/index.js')
  assert.ok(idx.includes("dayflow.flowBlockOf(curWsDir, Date.now(), { skipChat: true })"), '主信封注入（skipChat）')
  assert.ok(idx.includes('flow: () => { try { return dayflow.flowBlockOf(curWsDir'), 'chatter flow 依赖')
  assert.ok(!idx.includes("path.join(curWsDir(), 'self', 'days')"), 'recallHint 的 curWsDir() 误调用已修')
  assert.ok(idx.includes("path.join(curWsDir, 'self', 'days')"), 'recallHint 改为字符串拼接')
})
