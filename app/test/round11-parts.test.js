'use strict'
/**
 * round11 — B 线（身体部位触摸感知）纯逻辑回放（0.94.0）
 *
 * 任务书 §5/§6：
 *  B 线要求十一类 canonical part + 双侧 side + 旧名兼容映射 + 保序合并摘要。
 *  本文件固化 parts 模块的契约（唯一命名表）：归一、展示名、动作分级、合并摘要。
 *  渲染层命中与宿主接线（onTapHook / noteTouch）走真模型取证（captures/touch-hit-dump）
 *  与 I01 集成回放，不在本文件范围内。
 */
const test = require('node:test')
const assert = require('node:assert')
const parts = require('../src/main/companion/parts')

/* ---------------- B01-a：十一类 canonical part ---------------- */
test('CANON_PARTS 必须是任务书定义的十一类', () => {
  assert.deepStrictEqual(
    [...parts.CANON_PARTS].sort(),
    ['arm', 'calf', 'chest', 'face', 'foot', 'head', 'palm', 'private_area', 'shoulder', 'thigh', 'waist'].sort()
  )
  assert.deepStrictEqual(parts.LEGACY_PARTS.sort(), ['body', 'leg'].sort())
})

/* ---------------- B01-b：旧名兼容映射（消费端统一 normalize） ---------------- */
test('旧名 → canonical：breast→chest、weast→waist、arm_l→arm:left、hand→palm', () => {
  assert.deepStrictEqual(parts.normalize('breast'), { part: 'chest', side: 'unknown', legacy: true })
  assert.deepStrictEqual(parts.normalize('weast'), { part: 'waist', side: 'unknown', legacy: true })
  assert.deepStrictEqual(parts.normalize('arm_l'), { part: 'arm', side: 'left', legacy: true })
  assert.deepStrictEqual(parts.normalize('arm_r'), { part: 'arm', side: 'right', legacy: true })
  assert.deepStrictEqual(parts.normalize('hand'), { part: 'palm', side: 'unknown', legacy: true })
  // leg 是历史泛称：边界不确定就保留泛称，不乱猜成大腿（名字未变 → legacy:false）
  assert.deepStrictEqual(parts.normalize('leg'), { part: 'leg', side: 'unknown', legacy: false })
  assert.deepStrictEqual(parts.normalize('body'), { part: 'body', side: 'unknown', legacy: false })
})

test('复合键 "foot:right" 归一为 part+side；未知部位原样保留标 unknown（不乱猜）', () => {
  assert.deepStrictEqual(parts.normalize('foot:right'), { part: 'foot', side: 'right', legacy: false })
  assert.deepStrictEqual(parts.normalize('head'), { part: 'head', side: 'unknown', legacy: false })
  assert.deepStrictEqual(parts.normalize('face:left'), { part: 'face', side: 'left', legacy: false })
  const unk = parts.normalize('tail')
  assert.strictEqual(unk.unknown, true)
  assert.strictEqual(unk.part, 'tail')
  assert.strictEqual(parts.normalize(''), null)
  assert.strictEqual(parts.normalize(null), null)
})

/* ---------------- B01-c：展示名 ---------------- */
test('displayOf：foot:right→右脚、calf→小腿、未知部位显示原名', () => {
  assert.strictEqual(parts.displayOf('foot:right'), '右脚')
  assert.strictEqual(parts.displayOf('foot:left'), '左脚')
  assert.strictEqual(parts.displayOf('calf'), '小腿')
  assert.strictEqual(parts.displayOf('palm'), '手')
  assert.strictEqual(parts.displayOf('tail'), 'tail')
})

/* ---------------- B02：动作分级（感知与反馈解耦的裁决表） ---------------- */
test('TOUCH_ACTION：head/palm=pet，chest/waist/private_area=invade，其余部位=poke', () => {
  assert.strictEqual(parts.TOUCH_ACTION.head, 'pet')
  assert.strictEqual(parts.TOUCH_ACTION.palm, 'pet')
  assert.strictEqual(parts.TOUCH_ACTION.chest, 'invade')
  assert.strictEqual(parts.TOUCH_ACTION.waist, 'invade')
  assert.strictEqual(parts.TOUCH_ACTION.private_area, 'invade')
  for (const p of ['face', 'arm', 'shoulder', 'thigh', 'calf', 'foot', 'body', 'leg']) {
    assert.strictEqual(parts.TOUCH_ACTION[p], 'poke', p + ' 应为 poke')
  }
})

/* ---------------- B03：mergeTouches 保序摘要（部位保真核心） ---------------- */
test('mergeTouches：先碰右脚又点小腿 → 保序、不把脚写成腿', () => {
  const m = parts.mergeTouches([
    { eventId: 'e1', part: 'foot:right', ts: 1 },
    { eventId: 'e2', part: 'calf', ts: 2 }
  ])
  assert.strictEqual(m.summary, '碰了右脚，又碰了小腿')
  assert.strictEqual(m.total, 2)
  assert.strictEqual(m.dropped, 0)
})

test('mergeTouches：连续同类合并计数，跨类保持先后', () => {
  const m = parts.mergeTouches([
    { eventId: 'a', part: 'calf' },
    { eventId: 'b', part: 'calf' },
    { eventId: 'c', part: 'head' },
    { eventId: 'd', part: 'calf' }
  ])
  assert.strictEqual(m.summary, '碰了小腿（×2），又碰了头，又碰了小腿')
})

test('mergeTouches：eventId 相同的重复上报只算一次（dropped 计数）', () => {
  const m = parts.mergeTouches([
    { eventId: 'x', part: 'head' },
    { eventId: 'x', part: 'head' },
    { eventId: 'x', part: 'head' }
  ])
  assert.strictEqual(m.total, 1)
  assert.strictEqual(m.dropped, 2)
  assert.strictEqual(m.summary, '碰了头')
})

test('mergeTouches：旧名字符串事件归一后再合并（旧渲染层/手机链兼容）', () => {
  const m = parts.mergeTouches([
    { part: 'breast' },
    { part: 'weast' },
    { part: 'arm_l' }
  ])
  // 胸→腰→左臂：全保真，不再压成「碰了你的身体 ×3」
  assert.strictEqual(m.summary, '碰了胸，又碰了腰，又碰了左手臂')
})

test('mergeTouches：空输入/无效部位安全', () => {
  assert.strictEqual(parts.mergeTouches([]).summary, '')
  assert.strictEqual(parts.mergeTouches(null).total, 0)
  const m = parts.mergeTouches([{ part: '' }, null])
  assert.strictEqual(m.total, 0)
})

/* ---------------- B04：keyOf 稳定键（去重/账本用） ---------------- */
test('keyOf：双侧部位带 side 后缀，unknown 不带', () => {
  assert.strictEqual(parts.keyOf('foot:right'), 'foot:right')
  assert.strictEqual(parts.keyOf('head'), 'head')
  assert.strictEqual(parts.keyOf({ part: 'arm', side: 'left' }), 'arm:left')
})
