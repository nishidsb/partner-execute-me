// missing.js 缝②「惦记」纯逻辑防回归（0.76.0；0.83.0 阶段 3 收窄为纯感知层）
//  - resolveTick 状态机：away 连续 2 tick 确认离开、present 连续 2 tick 确认回来、
//    gaming 让位不清账、闪走闪回不产生事件
//  - 0.83.0：分档台词表（backLineOf）已删除——欢迎台词必须由候选证据 + 模型生成，
//    这台词表就是「无来由的欢迎」的样板；改动后这里锁死它不会复活。
//  - moodDeltaOf 封顶
//  - create() 注入壳：cfgGet 关闸不 tick、simulateBack 直通 onBack（带事件对象）
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const M = require('../src/main/companion/missing')

test('resolveTick: 连续 away 两拍确认离开', () => {
  let s = M.resolveTick(null, 'present')
  assert.equal(s.event, null)
  s = M.resolveTick(s, 'away')
  assert.equal(s.phase, 'goneP')
  assert.equal(s.event, null)
  s = M.resolveTick(s, 'away')
  assert.equal(s.event, 'leave')
  assert.ok(s.awayAt > 0)
  // 继续 away 不重复发事件
  s = M.resolveTick(s, 'away')
  assert.equal(s.event, null)
})

test('resolveTick: gone→present 两拍确认回来，awayAt 清零', () => {
  let s = { phase: 'gone', count: 0, awayAt: 1000 }
  s = M.resolveTick(s, 'present')
  assert.equal(s.phase, 'backP')
  assert.equal(s.event, null)
  s = M.resolveTick(s, 'present')
  assert.equal(s.event, 'back')
  assert.equal(s.phase, 'none')
  assert.equal(s.awayAt, 0)
})

test('resolveTick: 闪走闪回（away 一拍就 present）不出事件', () => {
  let s = M.resolveTick(null, 'away')   // goneP count=1
  s = M.resolveTick(s, 'present')       // 出现 present 但还没确认过离开 → 直接回 none
  assert.equal(s.event, null)
  assert.equal(s.phase, 'none')
})

test('resolveTick: gaming 让位不清账，回 present 继续等确认', () => {
  let s = { phase: 'gone', count: 0, awayAt: 500 }
  s = M.resolveTick(s, 'gaming')
  assert.equal(s.phase, 'gone')          // 账还在
  s = M.resolveTick(s, 'present')
  assert.equal(s.phase, 'backP')
})

test('0.83.0：分档台词表已删除，本模块不再产出台词（表达走候选层）', () => {
  assert.equal(M.backLineOf, undefined, 'backLineOf 不许复活（它=无证据的欢迎）')
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'companion', 'missing.js'), 'utf8')
  assert.ok(!/好一阵子|我都有点担心了|想你什么时候回来/.test(src), '旧台词一句都不许留')
  assert.ok(!src.includes('sayNarration'), '感知层不许直接开口')
})

test('moodDeltaOf: leave 小失落固定，back 随时长封顶 0.16', () => {
  assert.equal(M.moodDeltaOf(0).leave, -0.03)
  const d1 = M.moodDeltaOf(3600e3).back
  const d4 = M.moodDeltaOf(8 * 3600e3).back
  assert.ok(Math.abs(d1 - 0.11) < 1e-9)
  assert.equal(d4, 0.16)
})

test('create: 关闸不 tick、simulateBack 交事件对象（awayMs/awayAt/backAt）、status 出账', () => {
  const events = []
  let on = true
  const inst = M.create({
    cfgGet: () => ({ missOn: on }),
    log: () => { },
    presence: () => 'present',
    onLeave: (e) => events.push('leave:' + !!e),
    onBack: (e) => events.push(e)
  })
  // 关闸：tick 走 away 也不出事件
  on = false
  inst.tick(); inst.tick()
  assert.deepEqual(events, [])
  // 开闸模拟回来：直通事件对象（宿主拿它登记候选）
  on = true
  const r = inst.simulateBack(90 * 60e3)
  assert.equal(r.awayMs, 90 * 60e3)
  const ev = events[0]
  assert.equal(typeof ev, 'object', 'onBack 收到事件对象，不是裸数字')
  assert.equal(ev.awayMs, 90 * 60e3)
  assert.ok(ev.awayAt > 0 && ev.backAt >= ev.awayAt, '来源时刻齐全（候选要用它算有效期）')
  const st = inst.status()
  assert.equal(st.lastEvent.kind, 'back')
  assert.equal(st.lastAwayMin, 90)
})
