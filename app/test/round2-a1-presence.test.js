'use strict'
/**
 * 0.86.0（第二轮 A1）在场信号适配：真实 presence 输出 → 真实适配 → 真实 missing 状态机
 *
 * 修复前的失败形态（0.85.0）：宿主写 `presenceState().name`，字符串没有 .name，
 * undefined 被 missing 的 `|| 'present'` 兜底 —— 于是无论他离开多久，missing 永远
 * 收到 present，离开/回来事件一次都不成立，新版欢迎没有真实事件来源。
 *
 * 本文件**不使用 simulateBack()**：所有事件都必须由 tick() 状态机在防抖后自己产生，
 * 原始信号取自 presenceState.resolveState()（真机三态汇聚的纯函数），
 * 再经 presence.signalReader() 适配进 missing.create()。
 */
const test = require('node:test')
const assert = require('node:assert')

const presence = require('../src/main/companion/presence')
const missingMod = require('../src/main/companion/missing')
const { resolveState } = require('../src/main/companion/presenceState')

const T0 = 1_700_000_000_000
const TICK = 30 * 1000

/** 用真实三态汇聚函数产出原始信号（和真机同一条纯函数链） */
const rawOf = {
  present: () => resolveState({ idleSec: 5, gameOn: false, locked: false, inUse: false }),
  away: () => resolveState({ idleSec: 20 * 60, gameOn: false, locked: false, inUse: false }),
  gaming: () => resolveState({ idleSec: 20 * 60, gameOn: true, locked: false, inUse: false })
}

/**
 * 一套真实链路：raw 可变 → signalReader 适配 → missing.create。
 * 时钟用 Date.now 打桩（missing.tick 的时机判定自己读 Date.now），测试内串行，用完还原。
 */
function rig (initial = 'present') {
  const logs = []
  const leaves = []
  const backs = []
  let rawKey = initial
  let now = T0
  const realNow = Date.now
  Date.now = () => now
  const read = presence.signalReader(() => rawOf[rawKey](), (m) => logs.push(m))
  const inst = missingMod.create({
    cfgGet: () => ({ missOn: true }),
    log: (m) => logs.push(m),
    presence: read,
    onLeave: (e) => leaves.push(e),
    onBack: (e) => backs.push(e)
  })
  return {
    inst,
    logs,
    leaves,
    backs,
    setRaw (k) { rawKey = k },
    tick (n = 1) {
      for (let i = 0; i < n; i++) { now += TICK; inst.tick() }
    },
    advance (ms) { now += ms },
    restore () { Date.now = realNow }
  }
}

test('A1-1 持续在场：不产生任何离开/回来事件', () => {
  const r = rig('present')
  try {
    r.tick(40)   // 20 分钟都在
    assert.equal(r.leaves.length, 0)
    assert.equal(r.backs.length, 0)
    assert.equal(r.inst.status().phase, 'none')
    assert.equal(r.inst.status().lastEvent, null)
  } finally { r.restore() }
})

test('A1-2 在场转离开：防抖两次 tick 后只产生一次离开事件', () => {
  const r = rig('present')
  try {
    r.tick(3)
    r.setRaw('away')
    r.tick(1)
    assert.equal(r.leaves.length, 0, '第一次 tick 只进入待确认（goneP）')
    assert.equal(r.inst.status().phase, 'goneP')
    r.tick(1)
    assert.equal(r.leaves.length, 1, '连续两次 away 才确认离开')
    assert.equal(r.leaves[0].kind, undefined) // onLeave 载荷只有时间，不给台词
    assert.deepEqual(Object.keys(r.leaves[0]).sort(), ['awayAt', 'leaveAt'])
    assert.equal(r.inst.status().phase, 'gone')
  } finally { r.restore() }
})

test('A1-3 离开继续很久：不重复产生离开事件', () => {
  const r = rig('present')
  try {
    r.tick(2)
    r.setRaw('away')
    r.tick(2)
    assert.equal(r.leaves.length, 1)
    r.tick(40)   // 又过了 20 分钟
    assert.equal(r.leaves.length, 1, '同一次离开只记一次')
  } finally { r.restore() }
})

test('A1-4 回来并稳定在场：只产生一次回来事件，离开时长正确', () => {
  const r = rig('present')
  try {
    r.tick(2)
    r.setRaw('away')
    r.tick(2)              // 确认离开（awayAt = 此刻）
    r.tick(6)              // 又待了 3 分钟
    r.setRaw('present')
    r.tick(1)
    assert.equal(r.backs.length, 0, '第一次 present 只进入待确认（backP）')
    r.tick(1)
    assert.equal(r.backs.length, 1, '连续两次 present 才确认回来')
    assert.ok(r.backs[0].awayMs >= 3 * 60e3, '离开时长按确认离开那一刻起算')
    assert.ok(r.backs[0].awayMs <= 5 * 60e3)
  } finally { r.restore() }
})

test('A1-5 短暂抖动：away 一拍就回 present，无离开也无欢迎', () => {
  const r = rig('present')
  try {
    r.tick(3)
    r.setRaw('away')
    r.tick(1)              // 只到 goneP
    r.setRaw('present')
    r.tick(1)
    assert.equal(r.leaves.length, 0)
    assert.equal(r.backs.length, 0)
    assert.equal(r.inst.status().phase, 'none')
  } finally { r.restore() }
})

test('A1-6 无效状态：保留上一个有效状态，只诊断一次，不伪造事件', () => {
  const r = rig('present')
  try {
    r.tick(2)
    r.setRaw('away')
    r.tick(2)
    assert.equal(r.leaves.length, 1)
    // 直接把适配器的原始信号换掉：模拟 presenceState 抛错/返回垃圾
    const bad = presence.signalReader(() => ({ weird: true }), (m) => r.logs.push(m))
    assert.equal(bad(), 'unknown', '没有有效来源时保留未知')
    const diagnostics = r.logs.filter((m) => m.includes('无效在场状态'))
    assert.equal(diagnostics.length, 1, '同一原因只诊断一次，不 30s 刷一条')
    assert.ok(diagnostics[0].includes('object'), '诊断里带原始值，能查是什么送进来的')
  } finally { r.restore() }
})

test('A1-7 无效状态不推进状态机：离开待确认期间收到垃圾不会确认离开', () => {
  const r = rig('present')
  try {
    r.tick(2)
    r.setRaw('away')
    r.tick(1)                    // goneP
    const before = r.inst.status().phase
    const read = presence.signalReader(() => undefined, (m) => r.logs.push(m))
    assert.equal(read(), 'unknown', '未建立有效状态前不默认在场')
    assert.equal(r.inst.status().phase, before, '适配器本身不动 missing 状态机')
    assert.equal(r.leaves.length, 0)
  } finally { r.restore() }
})

test('A1-8 游戏让位：gaming 不清账，回 present 后才算回来', () => {
  const r = rig('present')
  try {
    r.tick(2)
    r.setRaw('away')
    r.tick(2)
    assert.equal(r.leaves.length, 1)
    r.setRaw('gaming')
    r.tick(6)                    // 挂机进全屏游戏 3 分钟
    assert.equal(r.backs.length, 0, '游戏中不判回来')
    assert.equal(r.inst.status().phase, 'gone', '离开账没有被 gaming 清掉')
    r.setRaw('present')
    r.tick(2)
    assert.equal(r.backs.length, 1, '真正回到电脑前才算回来')
  } finally { r.restore() }
})

test('A1-9 适配表：两套状态集合都收进来，未知值显式失败', () => {
  const cases = [
    ['present', 'present'], ['here', 'present'],
    ['away', 'away'], ['gone', 'away'],
    ['gaming', 'gaming'],
    [' Present ', 'present']
  ]
  for (const [raw, want] of cases) {
    const r = presence.adaptSignal(raw)
    assert.equal(r.ok, true, raw)
    assert.equal(r.state, want, raw)
  }
  for (const bad of [undefined, null, '', 0, {}, [], 'present-ish', false]) {
    const r = presence.adaptSignal(bad)
    assert.equal(r.ok, false, String(bad))
    assert.equal(r.state, '')
    assert.ok(r.why.startsWith('invalid:'))
  }
})

test('A1-10 读取抛错：保留上一个有效状态，不把异常当离开', () => {
  const logs = []
  let mode = 'away'
  const read = presence.signalReader(() => {
    if (mode === 'boom') throw new Error('powerMonitor 不可用')
    return mode
  }, (m) => logs.push(m))
  assert.equal(read(), 'away')
  mode = 'boom'
  assert.equal(read(), 'away', '读不到证据时维持上一个有效状态')
  assert.ok(logs.some((m) => m.includes('在场信号读取失败')))
  assert.ok(logs.some((m) => m.includes('powerMonitor 不可用')), '诊断带原始错误')
})

test('A1-11 宿主接线：两处读点不再读 .name，missing 收到适配器', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(!/presenceState\(\)\.name\s*\}/.test(src), '宿主不再对字符串取 .name（0.85.0 的根因）')
  assert.ok(src.includes('presence.signalReader('), '唯一适配器接在宿主上')
  assert.ok(src.includes('presence: readPresenceSignal'), 'missing 拿的是适配器而不是裸三态')
})

test('A1-12 手动模拟入口不污染真实账本', () => {
  const r = rig('present')
  try {
    r.tick(3)
    r.inst.simulateBack(30 * 60e3)
    assert.equal(r.backs.length, 1, '模拟入口只回调，不推状态机')
    assert.equal(r.inst.status().phase, 'none', '状态机没被模拟成「离开过」')
    r.tick(3)
    assert.equal(r.leaves.length, 0, '模拟不会留下离开账')
    assert.equal(r.backs.length, 1)
  } finally { r.restore() }
})
