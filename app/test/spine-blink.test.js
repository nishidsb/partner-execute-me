'use strict'
/* 0.91.0 Spine 任务书 A（SPINE-BLINK-STABILITY-SOFA-REWORK）· 清醒眨眼自守卫
 *
 * 事实基线（源码核实）：
 * - 骨架自带完整眼部动画族（tools/spine-expansion/derived/baseline-json/standing.json）：
 *   facial_eye_002_active = 闭眼贴片（隐藏眼球/眼白/高光 + 闭睫毛），
 *   facial_eye_001_active = 睁眼。此前只有打盹在用闭眼，清醒分支没有任何眼睑调度
 *   ——「清醒时不眨眼」就是缺失发生在播放调度层，不是资产层。
 * - 眨眼走专用轨 7（高于表情轨 5）：闭眼贴片短促一放，轨道清空回 setup 睁眼；
 *   打盹/真睡着（napShow.on）绝不眨（A2：睡着的闭眼优先）。
 * - 调度模块级单例：stop()/start() 走代次，骨架重载后旧回调自弃（A3）；
 *   时钟与随机源可注入，测试不真等 2~6s。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const blink = require(path.join(ROOT, 'src/renderer/shared/spine-blink.js'))

/** 假时钟：setTimeout 记账不真等，手动 pump(ms) 推进 */
function fakeClock () {
  const jobs = new Map()
  let seq = 0
  let now = 0
  return {
    now: () => now,
    setTimeout (fn, ms) { const id = ++seq; jobs.set(id, { fn, at: now + ms }); return id },
    clearTimeout (id) { jobs.delete(id) },
    pump (ms) {
      const end = now + ms
      for (;;) {
        let best = null
        for (const [id, j] of jobs) if (j.at <= end && (!best || j.at < best.j.at)) best = { id, j }
        if (!best) break
        jobs.delete(best.id)
        now = Math.max(now, best.j.at)
        best.j.fn()
      }
      now = end
    },
    pending: () => jobs.size
  }
}

test('overlay 页引入了眨眼调度脚本（漏 script 标签 = 功能静默失效）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/overlay/index.html'), 'utf8')
  assert.match(html, /shared\/spine-blink\.js/, 'index.html 少了 shared/spine-blink.js')
})

test('轨道与动画选型：轨 7 高于表情轨 5；闭眼件是官方 facial_eye_002_active', () => {
  assert.equal(blink.BLINK_TRACK, 7, '眨眼必须走高轨，盖得过在场表情（轨5）')
  assert.equal(blink.CLOSE_ANIM, 'facial_eye_002_active', '闭眼件=打盹同款官方闭眼贴片')
  assert.ok(blink.MIN_GAP_MS >= 2000 && blink.MAX_GAP_MS <= 8000, '间隔落在自然眨眼带（2~8s）')
  assert.ok(blink.MAX_GAP_MS > blink.MIN_GAP_MS, '间隔有变化带（自然感）')
})

test('调度：间隔在注入随机源下落在 [MIN,MAX)，到点会触发 apply', () => {
  const clock = fakeClock()
  const applied = []
  const gaps = []
  const sched = blink.createBlinkScheduler({
    setT: clock.setTimeout,
    clearT: clock.clearTimeout,
    random: () => 0.5,
    canBlink: () => true,
    apply: (spec) => { applied.push(spec); return true }
  })
  sched.start(clock.now())
  // start 时应挂着一个待发定时器
  assert.equal(clock.pending(), 1, 'start 后应有一个待发眨眼')
  // 随机源恒 0.5 → gap 应恰为中点
  clock.pump(blink.MAX_GAP_MS + 10)
  assert.equal(applied.length, 1, '到点应眨了一次')
  gaps.push(clock.now())
  assert.ok(applied[0].track === blink.BLINK_TRACK, 'apply 带轨道号')
  assert.equal(applied[0].closeAnim, blink.CLOSE_ANIM, 'apply 带闭眼动画名')
  sched.stop()
})

test('闸门：睡着（canBlink=false）绝不眨，但调度继续活着', () => {
  const clock = fakeClock()
  const applied = []
  const sched = blink.createBlinkScheduler({
    setT: clock.setTimeout,
    clearT: clock.clearTimeout,
    random: () => 0,
    canBlink: () => false,
    apply: (spec) => { applied.push(spec); return true }
  })
  sched.start(clock.now())
  clock.pump(blink.MAX_GAP_MS + 10)
  assert.equal(applied.length, 0, '睡着不许把角色睁开来（A2）')
  assert.ok(clock.pending() >= 1, '闸门挡下后仍要排下一班，不能死')
  sched.stop()
})

test('apply 返回 false（骨架没加载/没有闭眼件）时不记账、继续排班', () => {
  const clock = fakeClock()
  let calls = 0
  const sched = blink.createBlinkScheduler({
    setT: clock.setTimeout,
    clearT: clock.clearTimeout,
    random: () => 0,
    canBlink: () => true,
    apply: () => { calls++; return false }
  })
  sched.start(clock.now())
  clock.pump(blink.MAX_GAP_MS + 10)
  assert.ok(calls >= 1, '至少试过一次')
  assert.ok(clock.pending() >= 1, '失败后下一班还在')
  sched.stop()
})

test('A3：stop() 之后旧回调必须自弃（骨架换人，旧宿主不再眨）', () => {
  const clock = fakeClock()
  const applied = []
  const sched = blink.createBlinkScheduler({
    setT: clock.setTimeout,
    clearT: clock.clearTimeout,
    random: () => 0,
    canBlink: () => true,
    apply: (spec) => { applied.push(spec); return true }
  })
  sched.start(clock.now())
  sched.stop() // 立刻收口：模拟 disposeSpine / 骨架重载
  clock.pump(blink.MAX_GAP_MS + 10)
  assert.equal(applied.length, 0, '旧宿主的到点回调不许再写骨架')
  assert.equal(clock.pending(), 0, 'stop 后不残留待发定时器')
})

test('A3：start/stop 多轮只保留一套有效调度（新一代活着，旧代死透）', () => {
  const clock = fakeClock()
  let fires = 0
  const sched = blink.createBlinkScheduler({
    setT: clock.setTimeout,
    clearT: clock.clearTimeout,
    random: () => 0,
    canBlink: () => true,
    apply: () => { fires++; return true }
  })
  sched.start(clock.now())
  sched.start(clock.now()) // 骨架重载后再 start：旧代定时器必须被清掉
  clock.pump(blink.MIN_GAP_MS + 10)
  assert.equal(fires, 1, '两套调度叠加会一次到点眨两下——只许一套')
  sched.stop()
})
