'use strict'
/* 0.61.1 身体感受（本体感觉）：0.61.0 给了「她知道自己长什么样」，镔追问
 * 「我的要求是让她自己能够感受她自己的身体」→ 补感受层：
 *  ① FEEL_STATIC 静态指南（坐久腿麻/站久重心倒/说话喉咙震——感受可流露别硬报）
 *  ② postureFeel 姿态体感（被拎=悬空、窗台=风掠帽檐、坐地=尾椎凉、走=脚底实感）
 *  ③ lastTouchLine 触摸余韵（self.touchLog 2 分钟内最近一次 → 身上还留着的感觉）
 * 触摸的情绪账本（self.js annoyed）早就有，但「落在身上的感觉」从没给过她。 */
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const selfImage = require('../src/main/companion/selfImage')
const self = require('../src/main/companion/self')

test('静态指南：点明身体有感觉，且说感受该自然流露而非每句报状况', () => {
  const t = selfImage.FEEL_STATIC
  assert.ok(t.includes('腿会发麻') && t.includes('重心') && t.includes('喉咙'), '核心体感要素齐全')
  assert.ok(t.includes('不是布景'), '点破布景感')
  assert.ok(t.includes('不用每句都报告'), '防止她句句播报身体状况')
})

test('姿态体感：拎/甩/卡/地/窗台/走各有体感，未知姿态为空', () => {
  assert.ok(selfImage.postureFeel('正被他拎在手里').includes('悬'), '被拎→悬空')
  assert.ok(selfImage.postureFeel('刚被甩出去，正滑行减速').includes('惯性'), '被甩→惯性')
  assert.ok(selfImage.postureFeel('正坐在一张卡片上休息').includes('麻'), '坐卡片→腿麻')
  assert.ok(selfImage.postureFeel('正坐在地上休息').includes('凉'), '坐地→凉')
  assert.ok(selfImage.postureFeel('正趴在某个窗口的顶边（窗台）上').includes('帽檐'), '窗台→风掠帽檐')
  assert.ok(selfImage.postureFeel('正在屏幕上往左走（自己溜达）').includes('实感'), '走动→脚底实感')
  assert.strictEqual(selfImage.postureFeel(null), '', '无姿态→无体感行')
  assert.strictEqual(selfImage.postureFeel('正在安静模式里待着'), '', '安静模式没有特殊体感')
})

test('触摸余韵：最近一次触摸落在身上的感觉，2 分钟外不算', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-feel-'))
  selfImage.setWsDir(ws)
  // 摸头 → 头顶温热
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'pet' }] })
  assert.ok(selfImage.lastTouchLine().includes('温热'), '摸头→温热')
  // 戳 → 痒
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'poke' }] })
  assert.ok(selfImage.lastTouchLine().includes('痒'), '戳→痒')
  // 放下 / 甩出
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'drop' }] })
  assert.ok(selfImage.lastTouchLine().includes('踩回实地'), '放下→脚底落地')
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'throw' }] })
  assert.ok(selfImage.lastTouchLine().includes('心跳'), '甩出→心跳')
  // 3 分钟前的旧触摸：余韵早就散了
  self.patchState(ws, { touchLog: [{ t: Date.now() - 180000, a: 'pet' }] })
  assert.strictEqual(selfImage.lastTouchLine(), '', '超 2 分钟不算余韵')
  // 非触摸动作（talk）没有体感映射
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'talk' }] })
  assert.strictEqual(selfImage.lastTouchLine(), '', 'talk 不产生身体余韵')
  selfImage.setWsDir('')
  assert.strictEqual(selfImage.lastTouchLine(), '', '没挂 wsDir 不读')
})

test('完整块与 mini 块都带体感与余韵；mini 仍不带词表与静态指南', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-feel2-'))
  self.patchState(ws, { touchLog: [{ t: Date.now(), a: 'pet' }] })
  selfImage.setWsDir(ws)
  const full = selfImage.blockOf('正趴在某个窗口的顶边（窗台）上')
  assert.ok(full.includes('你此刻的体感') && full.includes('帽檐'), '完整块带姿态体感')
  assert.ok(full.includes('身上的余韵') && full.includes('温热'), '完整块带触摸余韵')
  assert.ok(full.includes('这具身体有感觉'), '完整块带静态指南')
  const mini = selfImage.miniOf('正坐在地上休息')
  assert.ok(mini.includes('你此刻的体感') && mini.includes('凉'), 'mini 带体感')
  assert.ok(mini.includes('身上的余韵'), 'mini 带余韵')
  assert.ok(!mini.includes('这具身体有感觉'), 'mini 不带静态指南（省 token）')
  assert.ok(!mini.includes('晃脚') && !mini.includes('猫爪'), 'mini 仍不带词表')
  selfImage.setWsDir('')
})

test('wsDir 已挂进 syncInner（静态锁）：切角色跟着换触摸流水', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(src.includes('selfImage.setWsDir(wsDir)'), 'syncInner 里给 selfImage 喂 wsDir')
})
