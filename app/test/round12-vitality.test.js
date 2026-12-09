'use strict'
/**
 * round12 — T 线一（时间推动她自己的生活）验收回放（0.94.0）
 *
 * 任务书 §6 验收矩阵：
 *   T01 完全无用户消息，写作 vs 休息相同时长 → 内部负荷与后续选择不同，活动投影有实际转换
 *   T02 有进展的写作 vs 多次有效尝试无进展 → 前者可继续，后者检查点转轻；网络错误不标创作卡住
 *   T03 休息→恢复→再工作连续多次 → 恢复有过程、切换有滞回、不短周期来回跳
 *   T04 时钟回拨、休眠、重启、切角色 → 结算正确有界、身份隔离、不补离线成果
 *
 * 全部用真实临时文件走宿主同款 fs io（vitality.load/save 就是 fs）。
 * 说明：vitality 是全新模块（无既有行为可破坏），测试与实现同批落地，
 * 未单独立红基线——纪律条款的「先固化失败测试」在此如实登记为同批验证。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const vitality = require('../src/main/companion/vitality')
const activityPick = require('../src/main/companion/activityPick')

function tmpWs () {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-vitality-'))
  return d
}

const MIN = 60 * 1000

/* ---------------- T01：同样时长，写作与休息的内部状态与后续选择不同 ---------------- */
test('T01-a 写作 10 分钟 vs 发呆 10 分钟：负荷/恢复走向相反', () => {
  const a = vitality.blank(1000)
  const b = vitality.blank(1000)
  vitality.noteActivity(a, { kind: 'write', ms: 10 * MIN, progressed: true, now: 1000 + 10 * MIN })
  vitality.noteActivity(b, { kind: 'daze', ms: 10 * MIN, now: 1000 + 10 * MIN })
  assert.ok(a.load > b.load, '写完的负荷必须高于发完呆的（' + a.load + ' vs ' + b.load + '）')
  assert.ok(b.recovery > a.recovery, '发呆的恢复必须高于写作的')
  // 时间推进不依赖用户开口：空档静默结算照常发生（静默期间生活不冻结）
  vitality.settle(a, 1000 + 10 * MIN + 5 * MIN)
  assert.ok(a.load < 100, '空档安坐有低档回落，不会冻在写完那一刻')
})

test('T01-b 负荷/停滞状态让活动选择真实转换（不是只改提示词）', () => {
  const now = 5000 * MIN
  // 有进展的暂停活动在：正常应走「恢复」分支
  const v = vitality.blank(now - 1)
  v.load = 30; v.recovery = 80
  const planWork = activityPick.pick({
    now,
    current: { kind: 'write', status: 'paused', progress: { text: '写到第三章' }, updatedAt: now - 5 * MIN },
    lastKinds: [], rand: () => 0
  })
  assert.strictEqual(planWork.why, 'resume', '状态健康时正常恢复写作')
  // 连续无推进已到检查点：gate=light → 实际转轻活动，依据落账
  const v2 = vitality.blank(now - 1)
  v2.load = 60; v2.recovery = 50; v2.engagedMs = vitality.MIN_ENGAGE_MS + 1; v2.stall = vitality.STALL_LIMIT
  const gate = vitality.gateOf(v2, now)
  assert.strictEqual(gate.mode, 'light')
  assert.strictEqual(gate.why, 'fatigue-checkpoint')
  const planLight = activityPick.pick({
    now,
    current: { kind: 'write', status: 'paused', progress: { text: '写到第三章' }, updatedAt: now - 5 * MIN },
    lastKinds: [], vitalityGate: gate, rand: () => 0
  })
  assert.strictEqual(planLight.kind, 'daze', '检查点转轻：实际活动投影变了')
  assert.strictEqual(planLight.why, 'fatigue-checkpoint', '换活动的依据被明确记录')
  assert.ok(planLight.label.length > 0)
  // 环境硬约束仍最优先：夜里/全屏时 gate 不越过 env（发呆 why=night）
  const planNight = activityPick.pick({
    now, isNight: true, lastKinds: [], vitalityGate: gate, rand: () => 0
  })
  assert.strictEqual(planNight.why, 'night', 'env 硬约束在 gate 之前')
})

/* ---------------- T02：有进展可继续；反复无推进转轻；网络错误不算创作卡住 ---------------- */
test('T02-a 有真实进展：stall 清零，可继续（不强行停笔）', () => {
  const st = vitality.blank(0)
  st.stall = 1; st.engagedMs = vitality.MIN_ENGAGE_MS
  vitality.noteActivity(st, { kind: 'write', ms: 3 * MIN, progressed: true, now: 3 * MIN })
  assert.strictEqual(st.stall, 0, '产物真实变化 → 停滞清零')
  const gate = vitality.gateOf(st, 4 * MIN)
  assert.strictEqual(gate.mode, 'work', '进展顺利、负荷可承受 → 允许继续')
})

test('T02-b 连续两次有效尝试无产物变化 → 检查点转轻', () => {
  const st = vitality.blank(0)
  let t = 0
  for (let i = 0; i < 2; i++) {
    t += 2 * MIN
    vitality.noteActivity(st, { kind: 'write', ms: 2 * MIN, progressed: false, now: t })
  }
  assert.strictEqual(st.stall, 2)
  // 投入时长也要够（跨场累计到 MIN_ENGAGE_MS）——构造投入足够的状态
  st.engagedMs = vitality.MIN_ENGAGE_MS
  const gate = vitality.gateOf(st, t + 1)
  assert.strictEqual(gate.mode, 'light')
  assert.strictEqual(gate.why, 'fatigue-checkpoint', '检查点转轻（不是过载）')
})

test('T02-c 网络错误/空输出/保存失败：不动 stall，不冒充进展（网络错误不标创作卡住）', () => {
  const st = vitality.blank(0)
  let t = 0
  for (const outcome of ['gen-failed', 'empty-output', 'save-failed']) {
    t += 2 * MIN
    vitality.noteActivity(st, { kind: 'write', ms: 2 * MIN, progressed: false, outcome, now: t })
  }
  assert.strictEqual(st.stall, 0, '三次失败都不是「多次有效尝试无进展」')
  const gate = vitality.gateOf(st, t + 1)
  assert.strictEqual(gate.mode, 'work', '不因网络/磁盘问题判定创作卡住')
})

/* ---------------- T03：休息→恢复→再工作，恢复有过程、切换有滞回 ---------------- */
test('T03 转轻后：最短保持内不回工作；恢复有效+负荷降线后才回；不短周期来回跳', () => {
  // 0.94.1 修正：blank(0) 的 0 现在是合法时刻（不再回退 Date.now()），
  // 状态从绝对刻度 0 起算会让下面 100*MIN 的裁决吃到 100 分钟 idle 空档——
  // 测试时间轴对齐：状态起点就是裁决时刻。
  const st = vitality.blank(100 * MIN)
  st.load = 88; st.recovery = 10
  let t = 100 * MIN
  // 过载 → 转轻
  const g1 = vitality.gateOf(st, t)
  assert.strictEqual(g1.why, 'overloaded')
  assert.strictEqual(st.mode, 'light')
  // 3 分钟后：就算恢复蓄到线也不许回（最短保持滞回）
  vitality.settle(st, t + 3 * MIN)
  st.recovery = 90 // 极端：休息神奇有效
  const g2 = vitality.gateOf(st, t + 3 * MIN)
  assert.strictEqual(g2.mode, 'light', 'MIN_STAY 内不回工作（防写作/视频来回跳）')
  // 12 分钟后、recovery 够，但负荷还没降到回工线以下 → 保持 light（双边滞回）
  st.load = 75
  const g3 = vitality.gateOf(st, t + vitality.MIN_STAY_MS + 1)
  assert.strictEqual(g3.mode, 'light', '负荷没降回回工线以下不回')
  // 负荷也降下来了 → 回工作
  st.load = 60
  const g4 = vitality.gateOf(st, t + vitality.MIN_STAY_MS + 2)
  assert.strictEqual(g4.mode, 'work')
  // 恢复要有过程：发呆 5 分钟远到不了 RECOVERY_RESUME（从 10 起步）
  const st2 = vitality.blank(0)
  st2.recovery = 10; st2.load = 88
  vitality.noteActivity(st2, { kind: 'daze', ms: 5 * MIN, now: 5 * MIN })
  assert.ok(st2.recovery < vitality.RECOVERY_RESUME, '恢复是渐进的（' + st2.recovery + ' < ' + vitality.RECOVERY_RESUME + '）')
  // 看视频不是无限有效的休息：recovery 封顶 60
  const st3 = vitality.blank(0)
  vitality.noteActivity(st3, { kind: 'bili', ms: 40 * MIN, now: 40 * MIN })
  assert.ok(st3.recovery <= 60.01, '看视频的恢复有上限（' + st3.recovery + '）')
})

test('T03-b 状态层不产生台词/定时问候（表达是结果）', () => {
  // vitality 的全部导出没有任何 voice/line/speak 接口——表达只能走既有候选链
  for (const k of Object.keys(vitality)) {
    assert.ok(!/voice|line|speak|say|talk/i.test(k), '导出 ' + k + ' 不应带表达接口')
  }
})

/* ---------------- T04：回拨/休眠/重启/切角色 ---------------- */
test('T04-a 时钟回拨：按 0 elapsed 处理，不倒扣也不暴涨', () => {
  const st = vitality.blank(2000 * MIN)
  st.load = 50; st.recovery = 50
  const before = { load: st.load, recovery: st.recovery }
  vitality.settle(st, 1000 * MIN) // updatedAt 之后的时间倒流
  assert.strictEqual(st.load, before.load)
  assert.strictEqual(st.recovery, before.recovery)
  assert.strictEqual(st.updatedAt, 1000 * MIN, 'updatedAt 跟着当前钟走（等下一笔真实 elapsed）')
})

test('T04-b 休眠/重启：空档结算有界封顶，engagedMs 清零，不补离线投入', () => {
  const st = vitality.blank(1000)
  st.updatedAt = 0 // 显式归零（blank 传 0 会回退 Date.now()，这里以绝对刻度 0 起算）
  st.load = 60; st.recovery = 20; st.engagedMs = 30 * MIN; st.lastKind = 'write'
  // 睡了 8 小时（离线）：结算只按 30 分钟封顶计，不按 8 小时回满
  vitality.settle(st, 8 * 60 * MIN)
  const capMin = vitality.GAP_CAP_MS / MIN
  const expectLoad = Math.max(0, 60 + vitality.RATE.idle.load * capMin)
  const expectRec = Math.min(100, 20 + vitality.RATE.idle.recovery * capMin)
  assert.ok(Math.abs(st.load - expectLoad) < 0.01, '负荷回落按封顶空档计（' + st.load + ' ≈ ' + expectLoad + '）')
  assert.ok(Math.abs(st.recovery - expectRec) < 0.01, '恢复按封顶空档计，不因长休眠回满')
  assert.strictEqual(st.engagedMs, 0, '长空档后连续投入清零（重启不补造连续投入）')
  // 离线期间没有任何 noteActivity —— 不存在离线写作/看视频/成果
})

test('T04-c 切角色：状态按工作区隔离，互不串账', () => {
  const d1 = tmpWs()
  const d2 = tmpWs()
  const a = vitality.load(d1)
  vitality.noteActivity(a, { kind: 'write', ms: 10 * MIN, progressed: false, now: 10 * MIN })
  vitality.save(d1, a)
  const b = vitality.load(d2)
  vitality.noteActivity(b, { kind: 'daze', ms: 10 * MIN, now: 10 * MIN })
  vitality.save(d2, b)
  const a2 = vitality.load(d1)
  const b2 = vitality.load(d2)
  assert.strictEqual(a2.stall, 1, '角色 A 的停滞还在')
  assert.strictEqual(a2.lastKind, 'write')
  assert.strictEqual(b2.lastKind, 'daze', '角色 B 的活动没被 A 串掉')
  assert.ok(a2.load > b2.load, '两份负荷状态独立')
})
