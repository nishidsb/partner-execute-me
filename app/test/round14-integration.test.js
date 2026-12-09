'use strict'
/**
 * round14 — I01 三线集成回放（0.94.0 交付）
 *
 * 任务书验收矩阵 I01：她写作一阵后安静换活动，用户说去煮饭几分钟回来，
 * 再碰她的脚 → 生活、用户事件认知、触觉与当前对话一致；能分别说明
 * 「我在做什么」「你未确认吃完」「刚碰的是脚」。
 *
 * 三条线在同一工作区、同一时间轴上串联（真实临时文件走宿主同款 fs io）：
 *   生活线（vitality+activityPick）· 用户事件线（userEvents）· 触觉线（parts）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const vitality = require('../src/main/companion/vitality')
const activityPick = require('../src/main/companion/activityPick')
const userEvents = require('../src/main/companion/userEvents')
const parts = require('../src/main/companion/parts')

const MIN = 60 * 1000
function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-i01-')) }

test('I01：写作停滞→检查点换轻活动 + 煮饭3分钟回来 + 碰脚——三线同轴一致', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN

  /* ── 生活线：她写作一阵（跨三场，有效尝试但无产物变化）→ 检查点换轻活动 ── */
  const v = vitality.load(ws)
  let t = t0
  for (let i = 0; i < 4; i++) { // 四场写作、每场 2 分钟、都没写出东西
    t += 2 * MIN
    vitality.noteActivity(v, { kind: 'write', ms: 2 * MIN, progressed: false, now: t })
  }
  v.engagedMs = Math.max(v.engagedMs, vitality.MIN_ENGAGE_MS) // 跨场累计有效投入到判定线
  const gate = vitality.gateOf(v, t + 1)
  assert.strictEqual(gate.mode, 'light', '连续无推进 → 检查点转轻')
  assert.strictEqual(gate.why, 'fatigue-checkpoint')
  vitality.save(ws, v)
  const plan = activityPick.pick({
    now: t + 1,
    current: { kind: 'write', status: 'paused', progress: { text: '第三章改到一半' }, updatedAt: t - MIN },
    lastKinds: ['write', 'write'],
    vitalityGate: gate, rand: () => 0
  })
  assert.strictEqual(plan.kind, 'daze', '她安静地放下草稿、换轻活动（活动投影实际转换）')
  assert.strictEqual(plan.why, 'fatigue-checkpoint')

  /* ── 用户事件线：他说去煮饭，3 分钟后回来 ── */
  const tu = t + 3 * MIN
  const r1 = userEvents.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: tu })
  assert.ok(r1.handled && r1.ev && r1.ev.kind === 'cook')
  userEvents.noteUserWords(ws, '我回来了', { channel: 'desktop', now: tu + 3 * MIN })
  const ueBlock = userEvents.block(ws, tu + 3 * MIN)
  assert.ok(ueBlock.includes('煮饭'))
  assert.ok(ueBlock.includes('不等于这件事完成'), '她能说清「你未确认吃完」')
  assert.ok(ueBlock.includes('轻确认'))

  /* ── 触觉线：他回来坐下时碰了她的脚，又碰了一下 ── */
  const touchSummary = parts.mergeTouches([
    { eventId: 't1', part: 'foot:right', ts: tu + 4 * MIN },
    { eventId: 't2', part: 'foot:right', ts: tu + 4 * MIN + 400 },
    { eventId: 't3', part: 'calf', ts: tu + 5 * MIN }
  ])
  assert.strictEqual(touchSummary.summary, '碰了右脚（×2），又碰了小腿', '部位保真摘要')
  assert.strictEqual(parts.TOUCH_ACTION.foot, 'poke')

  /* ── 三线一致：同一时刻的生活/事件/触觉上下文互不干扰、口径互恰 ── */
  const vNow = vitality.load(ws) // 切回来读到的是同一份状态（持久化有效）
  const gate2 = vitality.gateOf(vNow, tu + 5 * MIN)
  assert.strictEqual(gate2.mode, 'light', '生活线记忆连续：仍在轻活动保持期（滞回内不回工作）')
  const ueBlock2 = userEvents.block(ws, tu + 5 * MIN)
  assert.ok(ueBlock2.includes('煮饭'), '用户事件线记忆连续')
  assert.ok(!ueBlock2.includes('已经吃完'), '未确认完成的事实没有被时间篡改')
  // 她能分别说明三件事：依据都来自各自的账本，不互相覆盖
  const lifeLine = plan.why // 我在做什么：检查点转轻，依据在案
  const userLine = ueBlock2 // 你未确认吃完：事件块明示
  const touchLine = touchSummary.summary // 刚碰的是脚：部位保真
  assert.ok(lifeLine && userLine && touchLine)
})

test('I01-b 生活线与触摸/事件互不写对方的账本（隔离复核）', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  // 触摸/用户事件不该动 vitality 文件
  userEvents.noteUserWords(ws, '去洗澡', { channel: 'desktop', now: t0 })
  assert.ok(!fs.existsSync(path.join(ws, 'vitality.json')) || vitality.load(ws).lastKind === '', 'userEvents 不写 vitality 账')
  // vitality 入账不该动 user-events 文件
  const v = vitality.load(ws)
  vitality.noteActivity(v, { kind: 'daze', ms: 5 * MIN, now: t0 + MIN })
  vitality.save(ws, v)
  const st = userEvents.load(ws)
  assert.strictEqual(userEvents.flyingOf(st).length, 1, 'vitality 不写 user-events 账（洗澡事件仍在）')
})
