'use strict'
/* 0.98.3 盘腿随心意（主人 2026-11-24 反馈：自动盘腿 30 秒就停不是活人速度——
 * 坐下/盘腿是「随心意」的姿态，正常持续十几分钟，不该有硬性短时限）。
 *
 * 根因两处，都修：
 * 1. 主进程 restInPlace/restOnCard 自主休息 10~25s / 18~36s 硬闸起身 → sampleRestStayMs 重尾随机；
 * 2. 渲染层 fidget 池含 C 系（垂腿脚晃/膝盖开合）→ motion_add_C_001/003 命中
 *    motion_add_[CIJ] 不兼容正则 → 盘腿被自发小动作掐掉（idleRotate 30s 起拍）→
 *    退出正则收窄到真冲突的 C_001~C_009，fidget 池盘腿时剔除 C 系组。 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

function seeded (s) {
  let x = s >>> 0
  return () => {
    x |= 0; x = (x + 0x6D2B79F5) | 0
    let t = Math.imul(x ^ (x >>> 15), 1 | x)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const petSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/pet.js'), 'utf8')
const ovSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
const { sampleRestStayMs } = require('../src/main/companion/pet.js')

test('0.98.4 sampleRestStayMs：10 分钟以内的档位全删，最短 10 分钟、重尾在 10~30 分钟内', () => {
  const rand = seeded(7)
  let a = 0, b = 0, c = 0
  for (let i = 0; i < 3000; i++) {
    const ms = sampleRestStayMs(rand)
    assert.ok(ms >= 10 * 60_000, '不低于 10 分钟下限（第 ' + i + ' 次 ' + ms + '）')
    assert.ok(ms <= 30 * 60_000, '不超 30 分钟上限（第 ' + i + ' 次 ' + ms + '）')
    assert.ok(Number.isInteger(ms), '取整毫秒')
    if (ms < 14 * 60_000) a++
    else if (ms < 20 * 60_000) b++
    else c++
  }
  // 分布形态（±8pp 容差）：50/30/20 加权，全部 ≥10 分钟
  const pct = (n) => Math.round((n / 3000) * 100)
  assert.ok(Math.abs(pct(a) - 50) <= 8, '10~14 分钟约 50%（实际 ' + pct(a) + '%）')
  assert.ok(Math.abs(pct(b) - 30) <= 8, '14~20 分钟约 30%（实际 ' + pct(b) + '%）')
  assert.ok(Math.abs(pct(c) - 20) <= 8, '20~30 分钟约 20%（实际 ' + pct(c) + '%）')
})

test('0.98.4 sampleRestStayMs 缺省 rand 时用 Math.random，仍守边界', () => {
  for (let i = 0; i < 200; i++) {
    const ms = sampleRestStayMs()
    assert.ok(ms >= 10 * 60_000 && ms <= 30 * 60_000, '边界内 ' + ms)
  }
})

test('0.98.3 主进程：restInPlace/restOnCard 都走 sampleRestStayMs，旧死闸数值已移除', () => {
  assert.ok(petSrc.includes('sampleRestStayMs'), 'sampleRestStayMs 已定义')
  assert.ok(/function restInPlace \(\)[\s\S]*?const stay = sampleRestStayMs\(\)/.test(petSrc), 'restInPlace 用随机时长')
  assert.ok(/const stay = persistent \? 0 : sampleRestStayMs\(\)/.test(petSrc), 'restOnCard 自主休息用随机时长（persistent 持续坐不变）')
  assert.ok(!petSrc.includes('10000 + Math.random() * 15000'), '10~25s 死闸已移除')
  assert.ok(!petSrc.includes('18000 + Math.random() * 18000'), '18~36s 死闸已移除')
  assert.ok(petSrc.includes('随心意'), '注释说明随心意语义')
})

test('0.98.3 渲染层：不兼容退出正则收窄——I/J（盘腿配套）不再退盘腿，C_001~009 仍退', () => {
  assert.ok(!/motion_add_\[CIJ\]/.test(ovSrc), '过宽的 [CIJ] 正则已移除')
  assert.ok(/\/\^motion_add_C_00\[1-9\]_active\$\/\.test\(n\) \|\| \/\^motion_A_9\\d\\d_\//.test(ovSrc), '退出正则=C_001~009 ∪ A_9xx')
  assert.ok(ovSrc.includes('盘腿姿态的小调整'), '引用官方语义注释')
  // 触摸反应表核对：I/J 是 labeled 级部位反应（被摸脚），收窄后不再被误判为不兼容
  const touchSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/shared/touchReactions.js'), 'utf8')
  assert.ok(/motion_add_I_001_active/.test(touchSrc) && /motion_add_J_001_active/.test(touchSrc), 'I/J 触摸反应存在（前提确认）')
})

test('0.98.3 渲染层：盘腿期间自发小动作剔除 C 系组，上半身组照常', () => {
  assert.ok(/crossedLegsWanted && \/\^grp_c_\//.test(ovSrc), 'fidget 池盘腿剔除 grp_c_*')
  assert.ok(ovSrc.includes('FIDGET_GRPS'), '池常量仍在')
  // C 系组确实在原池里（前提确认：剔除才有意义）
  assert.ok(/sit: \['grp_c_01'/.test(ovSrc), '原池含 grp_c_01')
})
