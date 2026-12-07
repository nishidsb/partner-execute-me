'use strict'
/**
 * 0.52.0 Spine 空闲池轮换测试
 *
 * 目的：静止不再=复读机循环（活人感）。VRM 侧 0.45.52 有待机池，Spine 侧 0.52.0 补齐。
 * 任何一条被改坏当场红：池要建、轮换要挂、打断保护要在。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

test('0.52.0 Spine 空闲池：建池 + 困意系排除 + ctx 携带', () => {
  const src = R('../src/renderer/overlay/pet.js')
  assert.ok(src.includes('const idlePool = anims.filter'), '必须从骨架动画里建 idlePool')
  assert.ok(src.includes('sleepIdleRe'), '必须排除「困意」系 idle（motion_A_00[3-7]_idle，清醒轮换不选）')
  assert.ok(/spineAnimCtx = \{ state, anims, idle, idlePool/.test(src), 'spineAnimCtx 必须携带 idlePool（接回/轮换共用）')
  assert.ok(src.includes('scheduleIdleRotate()'), '加载完成必须排定下一次轮换')
  // 日志带池大小：真机验证「池里到底有几条」靠它
  assert.ok(src.includes('空闲池'), '加载日志必须报池大小（真机标定用）')
})

test('0.52.0 Spine 空闲池：轮换 tick 三道打断保护', () => {
  const src = R('../src/renderer/overlay/pet.js')
  assert.ok(src.includes('setInterval(idleRotateTick'), '轮换 tick 必须挂定时器')
  assert.ok(src.includes('__petDragging'), '拖拽中不得轮换')
  assert.ok(src.includes("classList.contains('is-walking')"), '走路中不得轮换')
  // 只有轨0 正在播池内 idle 才换——oneshot/触摸反应播一半绝不拦腰打断
  assert.ok(src.includes("pool.some((a) => a.name === curName)"), '轨0 非池内 idle（oneshot 等）时不得轮换')
})

test('0.52.0 Spine 空闲池：统一触摸与oneshot接回idle走池', () => {
  const src = R('../src/renderer/overlay/pet.js')
  // 摸头接回 / oneshot 接回 / 部位触摸接回——都不再写死 ctx.idle.name
  assert.ok(!/addAnimation\(0, ctx\.idle\.name, true, 0\)/.test(src), '不得再写死 ctx.idle.name（必须走 spineIdleBackfillName 换着播）')
  assert.ok(!/addAnimation\(0, idle\.name, true, 0\)/.test(src), 'showSpine 内的接回也不得写死 idle.name')
  assert.ok(src.includes('function spineIdleBackfillName'), '接回助手必须存在')
  const uses = src.split('spineIdleBackfillName(').length - 1
  assert.ok(uses >= 2, '统一触摸与oneshot两处接回实现必须使用池，实测 ' + uses)
  const tap = src.slice(src.indexOf('onTapHook = (cssX, cssY) => {'), src.indexOf('    spineLoadGen++'))
  assert.ok(tap.includes('playTouchMotion(hit.part, hit.side)'), '实际点击委托统一触摸路径，避免复制第三处接回实现')
})
test('0.52.1 空闲池轮换必须交叉淡化（禁止 mix=0 硬切）', () => {
  const src = R('../src/renderer/overlay/pet.js')
  // 加载处接线 defaultMix（此前只在 playSpineAction 首次发动作才设，加载后的切换全是硬切）
  assert.ok(/defaultMix = 0\.2/.test(src), '加载处必须设 defaultMix=0.2')
  // 轮换路径要有比全局更长的淡化
  const i = src.indexOf('function idleRotateTick')
  const j = src.indexOf('setInterval(idleRotateTick', i)
  assert.ok(i > 0 && j > i, 'idleRotateTick 必须存在')
  const seg = src.slice(i, j)
  assert.ok(/mixDuration = 0\.45/.test(seg), '轮换切换必须设 entry.mixDuration=0.45（姿势差异大，0.2 不够柔）')
})
