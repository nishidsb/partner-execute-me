'use strict'
/* 0.60.1 感知边界：没有摄像头，她却说「看着你沉迷屏幕时的侧脸」——
   陪伴人设把模型带得脑补了不存在的感知。修法 = senses.js 单源块注入全部四条
   生成链路（主聊天信封/嘀咕 chatter/看屏 watch/自主活动 autonomy），
   如实告诉她「看得到屏幕与键鼠节奏，看不到脸/动作/房间」；
   cameraOn 配置打开后文本自动切换（将来接真实视觉输入只改 senses.js）。 */
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const senses = require('../src/main/companion/senses')

test('没摄像头（默认/空配置）：明说看不见，禁止编造', () => {
  const t = senses.blockOf(null)
  assert.ok(t.includes('没有摄像头'), '点明没有摄像头')
  assert.ok(t.includes('看不见他的脸'), '列举看不见的东西')
  assert.ok(t.includes('禁止说') || t.includes('别装作看得见'), '有红线措辞')
  assert.ok(t.includes('屏幕内容') && t.includes('键盘鼠标'), '告诉她真正看得到什么')
})

test('cameraOn 打开（对象或函数配置）：切到「看得到动作表情」', () => {
  const obj = senses.blockOf({ cameraOn: true })
  assert.ok(obj.includes('有摄像头') && obj.includes('表情'), '对象配置生效')
  const fn = senses.blockOf(() => ({ cameraOn: true }))
  assert.ok(fn.includes('转述'), '函数配置生效')
  assert.notStrictEqual(obj, senses.blockOf({ cameraOn: false }), '关掉就回没摄像头版')
})

test('配置函数抛异常：按没有摄像头兜底', () => {
  assert.ok(senses.blockOf(() => { throw new Error('x') }).includes('没有摄像头'))
})

test('四条生成链路全部接线（静态锁，漏一条就还有编造）', () => {
  const R = (f) => fs.readFileSync(path.join(__dirname, '../src/main/companion', f), 'utf8')
  assert.ok(R('index.js').includes("key: 'senses'") && R('index.js').includes('senses.blockOf(c)'), '主聊天信封')
  assert.ok(R('chatter.js').includes("dayflow.nowBlockOf(now()) + '\\n' + senses.blockOf(cfgGet)"), '嘀咕 decide 使用同一注入时钟')
  const w = R('watch.js')
  assert.ok((w.match(/senses\.blockOf\(cfgGet\)/g) || []).length >= 2, '看屏两处 sys')
  const au = R('autonomy.js')
  assert.ok((au.match(/senses\.blockOf\(cfg\)/g) || []).length >= 2, '自主活动两处 sys')
})

test('index.js 提示词面不再有「主人」漏网（0.58.5 扫除补漏）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  for (const bad of ['当成主人答应', '主人让我看', '主人说要学习', '正在陪主人玩', '【场合变了】主人', '请主人到设置里']) {
    assert.ok(!src.includes(bad), '不应出现：' + bad)
  }
  // 0.81.0：「不许叫ご主人様」的规则原本只在 snubLine 提示词里（该链已下架），
  // 现在由欢迎台词承载——index.js 里不再需要这条规则本身
  const nudge = fs.readFileSync(path.join(__dirname, '../src/main/companion/idleNudge.js'), 'utf8')
  assert.ok(nudge.includes('不许叫「主人」'), '称呼禁令在剩下的生成路径里仍然生效')
})
