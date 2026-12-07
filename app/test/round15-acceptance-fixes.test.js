'use strict'
/**
 * round15 — 0.94.0 独立验收报告 F01~F05 反例回放（红基线→修复）
 *
 * 依据：docs/TIME-BODY-INDEPENDENT-ACCEPTANCE-20261119.md §2。
 * 纪律：先把验收反例固化为失败测试（红），再修生产链，回归转绿。
 *   F01 userEvents 把否定/问句/假设/回忆当事实 + 饭做好了误升级成吃完
 *   F02 休息段时长被当有效投入 + 恢复后旧停滞触发残留 + 缺事项区分
 *   F03 noteActivity 双重结算 + waitMs 不计 + 合法 0 被默认值吞
 *   F04 触摸载荷丢 side/poseGen（mergeTouches 与 normTouch）
 *   F05 命中几何不用 drawOrder、不查可见性/alpha、骨锚无条件置顶
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ue = require('../src/main/companion/userEvents')
const vitality = require('../src/main/companion/vitality')
const parts = require('../src/main/companion/parts')
const Parts = require('../src/renderer/shared/spine-parts')

const MIN = 60 * 1000
function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r15-')) }

/* ══════════════ F01：事件语义边界 ══════════════ */

test('F01-a 否定不是完成：「我还没吃完/我没有吃完」不得确认 done', () => {
  assert.deepStrictEqual(ue.extract('我还没吃完'), [], '还没吃完 ≠ 吃完了')
  assert.deepStrictEqual(ue.extract('我没有吃完'), [], '没有吃完 ≠ 吃完了')
  assert.deepStrictEqual(ue.extract('还没吃饭'), [], '还没吃饭 ≠ 吃过饭')
})

test('F01-b 问句不是陈述：对角色提问不建立用户事件', () => {
  assert.deepStrictEqual(ue.extract('你去煮饭了吗？'), [], '问句不当开始')
  assert.deepStrictEqual(ue.extract('你吃饭了吗'), [], '问句不当开始')
  assert.deepStrictEqual(ue.extract('洗澡了吗？'), [], '问句不当开始')
})

test('F01-c 假设不是现实：「如果我去煮饭呢」不建立当前事件', () => {
  assert.deepStrictEqual(ue.extract('如果我去煮饭呢'), [], '假设不当开始')
  assert.deepStrictEqual(ue.extract('假如我去煮饭'), [], '假设不当开始')
})

test('F01-d 回忆不是现在：「昨天我去煮饭了」不建立当前事件', () => {
  assert.deepStrictEqual(ue.extract('昨天我去煮饭了'), [], '回忆不当开始')
  assert.deepStrictEqual(ue.extract('上次去拿了快递'), [], '回忆不当开始')
})

test('F01-e 否定不能开启：「我不去洗澡了」不是 start shower', () => {
  assert.deepStrictEqual(ue.extract('我不去洗澡了'), [], '否定不当开始')
  assert.deepStrictEqual(ue.extract('先不煮饭了').map((a) => a.act), ['cancel'], '这是取消语义，不是开始（round13 既有契约）')
})

test('F01-f 组内互认不越级：「饭做好了」不等于「吃完了」（meal 不得被 doneCook 结论）', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去吃饭了', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '饭做好了', { channel: 'desktop', now: t0 + 5 * MIN })
  const st = ue.load(ws)
  const meal = st.events.find((e) => e.kind === 'meal')
  assert.ok(meal, '吃饭事件在案')
  assert.ok(ue.isFlying(meal), '饭做好了 ≠ 吃完了：meal 不得被结论（验收报告原话：做熟错误升级成吃完）')
  assert.notStrictEqual(meal.stageRaw, '饭做好了', 'meal 的阶段证据不得是做饭原话')
})

/* ══════════════ F02：休息段不算投入；恢复清停滞；事项区分 ══════════════ */

test('F02-a 休息的时长不是有效投入；恢复回工后旧停滞触发不再残留', () => {
  const ws = tmpWs()
  const st = vitality.load(ws)
  const t0 = 1000 * MIN
  let t = t0
  for (let i = 0; i < 4; i++) { // 四场写作、每场 2 分钟、无产物变化（验收报告同款序列）
    t += 2 * MIN
    vitality.noteActivity(st, { kind: 'write', ms: 2 * MIN, progressed: false, now: t })
  }
  const g1 = vitality.gateOf(st, t + 1)
  assert.strictEqual(g1.mode, 'light', '连续无推进 → 检查点转轻')
  assert.strictEqual(g1.why, 'fatigue-checkpoint')
  // 休息 10 分钟（发呆）
  vitality.noteActivity(st, { kind: 'daze', ms: 10 * MIN, now: t + 1 + 10 * MIN })
  assert.strictEqual(st.engagedMs, 0, '休息段时长被当成有效投入（验收报告 F02：engagedMs=600000）')
  // 满足回工三条件（最短保持已过 + 恢复有效 + 负荷降线）
  const g2 = vitality.gateOf(st, t + 1 + 10 * MIN + 1)
  assert.strictEqual(g2.mode, 'work', '恢复有效 → 回工')
  assert.strictEqual(st.stall, 0, '回工时旧停滞触发必须清零（验收报告 F02：stall=4 残留）')
  // 1ms 后再次裁决：不得立刻又被推回休息
  const g3 = vitality.gateOf(st, t + 1 + 10 * MIN + 2)
  assert.strictEqual(g3.mode, 'work', '刚回工 1ms 就 re-enter light/fatigue-checkpoint = F02 原缺陷')
})

test('F02-b 事项区分：换一件事（subject 变化），停滞从零计', () => {
  const st = vitality.blank(0)
  let t = 0
  for (let i = 0; i < 2; i++) {
    t += 2 * MIN
    vitality.noteActivity(st, { kind: 'write', ms: 2 * MIN, progressed: false, subject: '论文A', now: t })
  }
  assert.strictEqual(st.stall, 2, '同一事项连续两次无进展')
  t += 2 * MIN
  vitality.noteActivity(st, { kind: 'write', ms: 2 * MIN, progressed: false, subject: '小说B', now: t })
  assert.strictEqual(st.stall, 1, '换了事项：停滞重新计（不得把 A 的账算到 B 头上）')
})

/* ══════════════ F03：时间账不重叠；等待不算投入；合法 0 ══════════════ */

test('F03-a 同一区间不得双记：10 分钟 write 的负荷只按 write 速率结算', () => {
  const st = vitality.blank(1000)
  vitality.noteActivity(st, { kind: 'write', ms: 10 * MIN, progressed: true, now: 1000 + 10 * MIN })
  // 初始 load 20：写 10 分钟 → 20 + 2.2*10 = 42。双重结算会先按 idle 回落再叠加（实测 37）
  assert.ok(Math.abs(st.load - 42) < 0.05, '负荷 = 42（验收报告 F03：双重结算实测 37），实际 ' + st.load)
  assert.ok(Math.abs(st.recovery - 30) < 0.05, '恢复只被 write 消耗（60-3*10=30），不得同时吃到 idle 恢复，实际 ' + st.recovery)
  assert.strictEqual(st.engagedMs, 10 * MIN, '有效投入=10 分钟')
})

test('F03-b 重复上报不重叠：连续两笔 5 分钟 write 等价于一笔 10 分钟', () => {
  const a = vitality.blank(1000)
  vitality.noteActivity(a, { kind: 'write', ms: 5 * MIN, progressed: true, now: 1000 + 5 * MIN })
  vitality.noteActivity(a, { kind: 'write', ms: 5 * MIN, progressed: true, now: 1000 + 10 * MIN })
  const b = vitality.blank(1000)
  vitality.noteActivity(b, { kind: 'write', ms: 10 * MIN, progressed: true, now: 1000 + 10 * MIN })
  assert.ok(Math.abs(a.load - b.load) < 0.05, '两笔 5 分钟（' + a.load + '）与一笔 10 分钟（' + b.load + '）必须等账')
})

test('F03-c 等待不算有效投入：ms 里刨除 waitMs 后才计速率与投入', () => {
  const st = vitality.blank(1000)
  vitality.noteActivity(st, { kind: 'write', ms: 10 * MIN, waitMs: 4 * MIN, progressed: true, now: 1000 + 10 * MIN })
  assert.strictEqual(st.engagedMs, 6 * MIN, '有效投入 = 10-4 = 6 分钟（模型/IO 等待不是有效投入）')
  assert.ok(Math.abs(st.load - (20 + 2.2 * 6)) < 0.05, '负荷只按有效投入计（' + st.load + '）')
})

test('F03-d 合法 0 不得被默认值吞：load=0/recovery=0 读回还是 0', () => {
  const ws = tmpWs()
  fs.writeFileSync(path.join(ws, 'vitality.json'), JSON.stringify({
    load: 0, recovery: 0, engagedMs: 12345, stall: 2, mode: 'work', lightSince: 0, lightWhy: '', lastKind: 'write', updatedAt: 500
  }), 'utf8')
  const st = vitality.load(ws)
  assert.strictEqual(st.load, 0, 'load=0 是合法状态（被 || 默认吞成 20 = F03 原缺陷）')
  assert.strictEqual(st.recovery, 0, 'recovery=0 是合法状态（被吞成 60 = F03 原缺陷）')
  assert.strictEqual(st.engagedMs, 12345)
  assert.strictEqual(st.stall, 2)
})

test('F03-e 宿主静态锁：stageRunner 上报 waitMs 且用单调时钟计时', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/stageRunner.js'), 'utf8')
  assert.ok(/waitMs:/.test(src), 'noteActivity 调用必须上报 waitMs（模型/IO 等待）')
  assert.ok(/performance\.now\(\)/.test(src), '本场时长用单调时钟（performance.now），不裸用挂钟差值')
})

/* ══════════════ F04：触摸载荷 side/poseGen 全链保留 ══════════════ */

test('F04-a mergeTouches 读对象 side 字段：左右脚不得合并成「脚（×2）」', () => {
  const m = parts.mergeTouches([
    { part: 'foot', side: 'left', eventId: '1' },
    { part: 'foot', side: 'right', eventId: '2' }
  ])
  assert.ok(m.summary.includes('左脚') && m.summary.includes('右脚'), '左右侧保真（验收报告 F04：实测「碰了脚（×2）」），实际：' + m.summary)
  const m2 = parts.mergeTouches([
    { part: 'arm', side: 'left', eventId: '1' },
    { part: 'arm', side: 'right', eventId: '2' },
    { part: 'arm', side: 'left', eventId: '3' }
  ])
  assert.ok(m2.summary.includes('左手臂') && m2.summary.includes('右手臂'), '手臂左右保真：' + m2.summary)
  assert.strictEqual(m2.counts.length, 3, '左→右→左不连续：保序不合并（各算一段）')
})

test('F04-b 复合键字符串形式不回退：foot:right 仍是右脚', () => {
  const m = parts.mergeTouches([{ part: 'foot:right', eventId: '1' }])
  assert.ok(m.summary.includes('右脚'))
})

test('F04-c normTouch 保留 side 与 poseGen（渲染层真实对象协议）', () => {
  const assistant = require('../src/main/assistant')
  assert.strictEqual(typeof assistant.normTouch, 'function', 'normTouch 必须导出（否则宿主链不可测）')
  const n = assistant.normTouch({ part: 'foot', side: 'right', eventId: 'e1', ts: 123, poseGen: 7, type: 'tap' })
  assert.ok(n, '归一不得失败')
  assert.strictEqual(n.part, 'foot')
  assert.strictEqual(n.side, 'right', 'side 必须来自载荷的 side 字段（验收报告 F04：归一后变 unknown）')
  assert.strictEqual(n.poseGen, 7, 'poseGen 必须保留（骨架重载判代次）')
  // part 自带 side 后缀时以后缀为准；显式 side 与后缀冲突时后缀优先（键内信息更具体）
  const n2 = assistant.normTouch({ part: 'foot:left', side: 'right', eventId: 'e2' })
  assert.strictEqual(n2.side, 'left', '复合键的后缀不被载荷 side 覆盖')
})

/* ══════════════ F05：命中几何 drawOrder + 可见性 ══════════════ */

/* —— mock 骨架（4.2 形态：无 pose 包装；attachment 直接回填固定方形顶点） —— */
function mkAtt (x0, y0, x1, y1) {
  const verts = [x0, y0, x1, y0, x1, y1, x0, y1]
  return {
    worldVerticesLength: 8,
    computeWorldVertices (slot, start, count, out, off, stride) {
      for (let i = 0; i < 8; i++) out[i] = verts[i]
    }
  }
}
function mkBone (name, parent, x, y) { return { data: { name }, parent, worldX: x, worldY: y } }
function mkSlot (name, bone, att, alpha) {
  return { data: { name }, bone, color: { a: alpha == null ? 1 : alpha }, getAttachment () { return att || null } }
}
function mkSkeleton (bones, slots, drawOrder) {
  const byName = new Map(bones.map((b) => [b.data.name, b]))
  return {
    bones, slots,
    drawOrder: drawOrder || slots,
    data: { height: 800 },
    findBone: (n) => byName.get(n) || null
  }
}

test('F05-a 区域 z 用当前 drawOrder，不用 slots 数组序', () => {
  const bArm = mkBone('hip', null, 0, 0)
  const s1 = mkSlot('BB_arm_L', bArm, mkAtt(0, 0, 10, 10))
  const s2 = mkSlot('BB_weast', bArm, mkAtt(20, 0, 30, 10))
  const sk = mkSkeleton([bArm], [s1, s2], [s2, s1]) // 绘制顺序：weast 先、arm 后
  const regions = Parts.deriveRegions({}, sk, {})
  const weast = regions.find((r) => r.part === 'waist')
  const arm = regions.find((r) => r.part === 'arm')
  assert.strictEqual(weast.z, 0, 'weast 在 drawOrder 里先画（验收报告 F05：实现用 slots 索引）')
  assert.strictEqual(arm.z, 1, 'arm 后画 = 更靠近观察者')
})

test('F05-b 不可见（alpha=0）的 slot 不派生区域', () => {
  const b = mkBone('hip', null, 0, 0)
  const hidden = mkSlot('00_leg_L_010', b, mkAtt(0, 0, 10, 10), 0)
  const sk = mkSkeleton([b], [hidden])
  const regions = Parts.deriveRegions({}, sk, {})
  assert.strictEqual(regions.find((r) => r.part === 'thigh'), undefined, '隐藏的大腿不得命中')
})

test('F05-c 骨锚区域 z 取相关可见 slot 的绘制序，不再无条件置顶', () => {
  const a1 = mkBone('arm_L_A1', null, 0, 0)
  const a4 = mkBone('arm_L_A4', a1, 460, 0)
  const l1 = mkBone('leg_L_A1', null, 0, 0)
  const armSlot = mkSlot('00_arm_L_010', a1, mkAtt(-50, -10, -40, 0)) // 手臂 mesh（可见）
  const thighSlot = mkSlot('00_leg_L_010', l1, mkAtt(0, 0, 10, 10))
  const sk = mkSkeleton([a1, a4, l1], [thighSlot, armSlot], [thighSlot, armSlot])
  const regions = Parts.deriveRegions({}, sk, {})
  const palm = regions.find((r) => r.part === 'palm')
  assert.ok(palm, '手臂链可见 → 手区域派生')
  assert.strictEqual(palm.z, 1, '手骨锚区域的 z=相关可见 slot（arm mesh）的绘制序 1，不是 zTop 哨兵（slots.length+1=' + (sk.slots.length + 1) + '）')
})

test('F05-d 骨锚整链不可见 → 区域不派生（隐藏的手不命中）', () => {
  const a1 = mkBone('arm_L_A1', null, 0, 0)
  const a4 = mkBone('arm_L_A4', a1, 460, 0)
  const hiddenArm = mkSlot('00_arm_L_010', a1, mkAtt(-50, -10, -40, 0), 0)
  const sk = mkSkeleton([a1, a4], [hiddenArm])
  const regions = Parts.deriveRegions({}, sk, {})
  assert.strictEqual(regions.find((r) => r.part === 'palm'), undefined, '整条手臂链都不可见 → 手区域不派生')
})

test('F05-e 手放在腿上：命中可见近层的手（骨锚 z 随臂 mesh 绘制序）', () => {
  const a1 = mkBone('arm_L_A1', null, 0, 0)
  const a4 = mkBone('arm_L_A4', a1, 5, 5)
  const l1 = mkBone('leg_L_A1', null, 0, 0)
  const thighSlot = mkSlot('00_leg_L_010', l1, mkAtt(0, 0, 10, 10)) // 大腿 mesh（画得早）
  const armSlot = mkSlot('00_arm_L_010', a1, mkAtt(-50, -10, -40, 0)) // 手臂 mesh（画得晚）
  const sk = mkSkeleton([a1, a4, l1], [thighSlot, armSlot], [thighSlot, armSlot])
  const regions = Parts.deriveRegions({}, sk, {})
  const hit = Parts.hitTest(regions, 5, 5) // 大腿 mesh 与手骨锚圆都盖住 (5,5)
  assert.strictEqual(hit.part, 'palm', '手画在腿后面（drawOrder 更晚）→ 命中手')
})

test('F05-f 隐藏的脚不命中：鞋/腿链全不可见 → foot 区域缺失，命中 null', () => {
  const l5 = mkBone('leg_L_A5', null, 251, -1462)
  const shoe = mkSlot('shoe', l5, mkAtt(240, -1470, 262, -1455), 0) // 鞋隐藏
  const sk = mkSkeleton([l5], [shoe])
  const regions = Parts.deriveRegions({}, sk, {})
  assert.strictEqual(regions.find((r) => r.part === 'foot'), undefined, '脚链不可见 → 不派生脚区域')
  assert.strictEqual(Parts.hitTest(regions, 251, -1462), null, '隐藏的脚处命中 null（不虚构）')
})

test('F05-g private_area 穿透服装特判保留（任务书 B 线规格，非本轮回退项）', () => {
  const waist = mkBone('waist', null, 0, 0)
  const legR = mkBone('leg_R', waist, 0, -100)
  const bodySlot = mkSlot('BB_body', waist, mkAtt(-10, -60, 10, -30)) // 服装/身体 BB 盖住私密点
  const sk = mkSkeleton([waist, legR], [bodySlot], [bodySlot])
  const regions = Parts.deriveRegions({}, sk, {})
  const hit = Parts.hitTest(regions, 0, -45)
  assert.strictEqual(hit.part, 'private_area', '私密区域特判最高优先（隔着服装也认）')
})
