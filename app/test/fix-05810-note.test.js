'use strict'
/**
 * 小屏幕手记落盘（0.58.1）。
 *
 * 实锤（2026-11-12 12:00 主人「你好像把角色的小屏幕手记的内容全删了」）：
 *   文件里 10 条正文全是 "[object Object]"（正好 15 字，日志里「写了15个字」也是这么来的），
 *   从第一条 11-09 05:43 起一条不落。她明明在屏幕上写了字（stage.appendText 的流是真的），
 *   只是落盘时把整个返回值对象 String() 了一下。
 *
 * 根因：chatStream / chatStreamAuto 的返回是 { content, toolResults }，不是字符串。
 *   全项目其余调用点都取 .content，只有 stageRunner 的写字场景没取。
 *
 * 契约：
 *   · 手记正文只认 .content（或本来就是字符串的）
 *   · 不是正文（空 / "[object Object]"）→ 当没有，这一轮不写（宁可少一条，也不写占位符）
 *   · 落盘前再校验一次，别的写入路径（留白回合）同样不许写占位符
 *   · 日期头跟本地时钟走（UTC 日期在凌晨 0~8 点会写成前一天）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const stageRunner = require('../src/main/companion/stageRunner')

test('0.58.1 手记正文只认 .content（返回值是对象也不许变成占位符）', () => {
  const r = { content: '今天下午窗外有只猫，看了我很久。', toolResults: [] }
  assert.strictEqual(stageRunner.noteBodyOf(r), '今天下午窗外有只猫，看了我很久。')
  assert.strictEqual(stageRunner.noteBodyOf('  直接是字符串  '), '直接是字符串')
  assert.strictEqual(stageRunner.noteBodyOf({ content: '   ' }), '', '空白正文当没有')
  assert.strictEqual(stageRunner.noteBodyOf(null), '')
  assert.strictEqual(stageRunner.noteBodyOf({ toolResults: [] }), '', '没有 content 不许退化成 [object Object]')
})

test('0.58.1 占位符一律不落盘', () => {
  assert.strictEqual(stageRunner.noteBodyOf('[object Object]'), '')
  assert.strictEqual(stageRunner.noteBodyOf({ content: '[object Object]' }), '')
})

test('0.58.1 写字场景取 .content，且落盘前有二次校验', () => {
  const src = R('src/main/companion/stageRunner.js')
  assert.ok(src.includes('full = noteBodyOf(r)'), '必须经 noteBodyOf 归一')
  assert.ok(!/full = String\(full \|\| ''\)/.test(src), '不许再把返回值整个 String() 掉')
  assert.ok(/手记正文不合法/.test(src), '落盘前要有「不是正文就不写」的护栏')
})

test('0.58.1 留白回合也不许写占位符，日期头用本地时钟', () => {
  const src = R('src/main/companion/blankRound.js')
  assert.ok(/手记正文不合法/.test(src), '留白落盘同样校验')
  assert.ok(src.includes("typeof text === 'string'"), '对象入参要取 content，不许直接 String()')
  const s2 = R('src/main/companion/stageRunner.js')
  assert.ok(s2.includes("const day = dt.getFullYear()"), '日期头用本地年月日')
  assert.ok(!/toISOString\(\)\.slice\(0, 10\)\s*$[\s\S]{0,40}const day/m.test(s2), '不再用 UTC 日期当日期头')
})

/* 端到端：跑真正的 sceneWrite（不是模拟落盘函数）。随机数钉成 0.7 → pickScene 选 write，
   模型桩返回真·对象形态 { content, toolResults }，跟 chatStreamImpl 一致。 */
test('0.58.1 端到端：写字场景把正文原样写进手记', async () => {
  const os = require('node:os')
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-note-e2e-'))
  const body = '我想先留住这个还没决定好的念头。现在不急着替它找结论，等有新的材料时，再看看最初的判断是否还站得住。'
  const origRandom = Math.random
  Math.random = () => 0.7   // 不满足 masterNote 的 <0.3（场景由 pickScene 钉住，0.84.0 起不再靠随机）
  try {
    const runner = stageRunner.create({
      cfgGet: () => ({ stageVoiceOn: false }),
      log: () => { },
      stage: { start () { }, scene () { }, thinking () { }, appendText () { }, fileView () { }, line () { }, done () { } },
      llm: {
        chatStreamWriting: async (a) => {
          try { a.onDelta && a.onDelta(body) } catch { }
          return { content: body, toolResults: [] }   // ← 就是线上那个形态
        }
      },
      llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: '', model: 'stub' }),
      wsDir: () => ws,
      roleId: () => 'note-object-fixture',
      spaceDir: () => path.join(ws, 'her-space'),
      sharedBlock: () => '',
      say: async () => null,
      sleep: async () => { },
      now: () => new Date(2026, 10, 12, 12, 10).getTime(),
      pickScene: () => 'write',
      spark: { claim: () => ({ ok: true }), release () { } }
    })
    await runner.runSession()
    const p = path.join(ws, 'her-space', '小屏幕手记.md')
    assert.ok(fs.existsSync(p), '手记文件应被创建')
    const txt = fs.readFileSync(p, 'utf8')
    assert.ok(txt.includes(body), '正文原样落盘；实际：' + txt.slice(0, 80))
    assert.ok(!txt.includes('[object Object]'), '绝不许再写占位符')
    assert.ok(/## 2026-11-12 12:10/.test(txt), '日期头用本地时间；实际：' + txt.split('\n')[1])
  } finally {
    Math.random = origRandom
    try { fs.rmSync(ws, { recursive: true, force: true }) } catch { }
  }
})

