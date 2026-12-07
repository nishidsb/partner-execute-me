'use strict'
/**
 * 0.88.0（第三轮返工 R5）注意力对动作的最终约束
 *
 * 已证实缺口：自语 45% 概率随机叠官方姿态组（chatterBody）完全绕过注意力，
 * 她正在听你说话时身体还在随机晃。这里给每个动作出口一个统一裁决，并逐条打。
 * 说明：Spine 素材能力有限，本轮**不补画/不重建骨架**，只保证「允许播的才播」。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const gate = require('../src/main/companion/actionGate')
const state = require('../src/main/companion/attentionState')
const attention = require('../src/main/companion/attention')

const T = 1_700_000_000_000

/* ---------------- 1. 出口清单 ---------------- */

test('R5-1 动作入口有清单：每项都写明类别/适用状态/有效期', () => {
  const ids = Object.keys(gate.OUTLETS)
  for (const id of ['attention-act', 'tool-act', 'chatter-pose', 'restore', 'furniture']) {
    assert.ok(ids.includes(id), '出口清单里有 ' + id)
    const o = gate.OUTLETS[id]
    assert.ok(o.label && o.kind, id + ' 有中文说明与类别')
    assert.ok(Array.isArray(o.blockStates), id + ' 写明哪些状态不许播')
    assert.ok(Number.isFinite(o.ttlMs), id + ' 写明有效期')
  }
})

test('R5-2 未知出口不再放行（0.88.1 R8-4 反转了 0.88.0 的判定）', () => {
  /* 0.88.0 这里断言 ok:true，理由是「避免误伤既有功能」。R8-4 复审指出：那等于给
     任何新调用点一张免检通行证——随手起个 outlet 名字就能绕过全部状态约束。
     现在未知出口一律拒绝，调用点必须先在 actionGate.OUTLETS 登记。 */
  const r = gate.allow({ outlet: 'nope', state: 'listening' })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'unknown-outlet')
})

/* ---------------- 2. 说话期间：随机姿态被拦，台词手势保留 ---------------- */

test('R5-3 她正在说：随机自语姿态被拦，与台词同步的手势照常', () => {
  const pose = gate.allow({ outlet: 'chatter-pose', state: 'speaking', at: T, now: T })
  assert.equal(pose.ok, false)
  assert.equal(pose.why, 'state:speaking')
  const gesture = gate.allow({ outlet: 'tool-act', state: 'speaking', at: T, now: T })
  assert.equal(gesture.ok, true, '说话时不能把所有动作简单清空——台词手势要能播')
})

test('R5-3b 听他说 / 正在想：随机姿态同样被拦（低优先级动作不抢占）', () => {
  for (const st of ['listening', 'thinking']) {
    const r = gate.allow({ outlet: 'chatter-pose', state: st, at: T, now: T })
    assert.equal(r.ok, false, st + ' 时不该叠随机姿态')
  }
  /* 在读写/待机时允许（保留原有细微动作的手感） */
  for (const st of ['idle', 'reading', 'writing', 'tooling']) {
    assert.equal(gate.allow({ outlet: 'chatter-pose', state: st, at: T, now: T }).ok, true, st)
  }
})

/* ---------------- 3. 过期作废：恢复补演不许补旧动作 ---------------- */

test('R5-4 恢复补演：超过窗口的动作作废（不补演过期动作）', () => {
  /* 0.88.1 R8-4：登记表的 TTL 改成与渲染层真实窗口一致的 8 秒。
     0.88.0 写的是 2 分钟——比实际行为宽 15 倍，属于「登记表比现实好看」。 */
  assert.equal(gate.OUTLETS.restore.ttlMs, 8000)
  const fresh = gate.allow({ outlet: 'restore', state: 'idle', at: T, now: T + 5 * 1000 })
  assert.equal(fresh.ok, true)
  const stale = gate.allow({ outlet: 'restore', state: 'idle', at: T, now: T + 9 * 1000 })
  assert.equal(stale.ok, false)
  assert.equal(stale.why, 'stale')
  /* 游戏让位后恢复：就算没过期，正在听/说也不补演 */
  assert.equal(gate.allow({ outlet: 'restore', state: 'listening', at: T, now: T + 1000 }).ok, false)
})

test('R5-5 台词动作也会过期：5 秒前的动作不再播（防止「回过神来演一个旧动作」）', () => {
  assert.equal(gate.allow({ outlet: 'tool-act', state: 'idle', at: T, now: T + 4000 }).ok, true)
  const r = gate.allow({ outlet: 'tool-act', state: 'idle', at: T, now: T + 9000 })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'stale')
})

/* ---------------- 4. 多入口去重 ---------------- */

test('R5-6 同一动作在多入口触发：按签名去重（5 分钟内不重复叠）', () => {
  const first = gate.allow({ outlet: 'chatter-pose', state: 'idle', at: T, now: T, signature: 'action:grp_c_01' })
  assert.equal(first.ok, true)
  const again = gate.allow({ outlet: 'chatter-pose', state: 'idle', at: T + 1000, now: T + 1000, signature: 'action:grp_c_01', lastAt: T })
  assert.equal(again.ok, false)
  assert.equal(again.why, 'dup')
  const later = gate.allow({ outlet: 'chatter-pose', state: 'idle', at: T + 6 * 60 * 1000, now: T + 6 * 60 * 1000, signature: 'action:grp_c_01', lastAt: T })
  assert.equal(later.ok, true, '过了冷却还能再演')
})

test('R5-6b 批量过滤：逐条给出允许/被拦原因', () => {
  const r = gate.filter(['nod', 'action:grp_c_01'], { outlet: 'chatter-pose', state: 'idle', at: T, now: T })
  assert.equal(r.kept.length, 2)
  const blocked = gate.filter(['nod'], { outlet: 'chatter-pose', state: 'listening', at: T, now: T })
  assert.equal(blocked.kept.length, 0)
  assert.equal(blocked.blocked[0].why, 'state:listening')
})

/* ---------------- 5. 状态快照：只缓存判定，不自己判 ---------------- */

test('R5-7 注意力快照：写入 decide() 的结果，出口读同一份', () => {
  state.clear()
  assert.equal(state.stateNow(T), 'idle', '没写过就是 idle')
  state.set(attention.decide({ generating: true }))
  assert.equal(state.stateNow(Date.now()), 'thinking')
  state.set(attention.decide({ speaking: true }))
  assert.equal(state.stateNow(Date.now()), 'speaking')
  state.clear()
  assert.equal(state.stateNow(Date.now()), 'idle')
})

test('R5-8 快照过期：10 分钟没更新按 idle 算（不会永远卡在 thinking）', () => {
  state.clear()
  state.set({ state: 'thinking', rank: 6, why: 'generating', acts: [] })
  const now = Date.now()
  assert.equal(state.stateNow(now), 'thinking')
  assert.equal(state.stateNow(now + 11 * 60 * 1000), 'idle')
})

test('R5-9 活动暂停/恢复时：注意力与投影一致（不是两套状态）', () => {
  state.clear()
  const running = attention.decide({ activity: { status: 'running', kind: 'write' } })
  assert.equal(running.state, 'writing')
  const paused = attention.decide({ activity: { status: 'paused', kind: 'write' } })
  assert.equal(paused.state, 'idle', '活动停了，身体不该还说在写')
  state.set(paused)
  assert.equal(state.stateNow(Date.now()), 'idle')
})

/* ---------------- 6. 真实接线：出口真的过闸 ---------------- */

test('R5-10 接线：自语的随机姿态与 pet_act 都走同一个裁决', () => {
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(idx.includes("outlet: 'chatter-pose'"), 'chatterBody 真的过闸')
  assert.ok(idx.includes('chatterPoseAt'), '同一姿态记时刻（去重）')
  const pb = fs.readFileSync(path.join(__dirname, '../src/main/petBridge.js'), 'utf8')
  assert.ok(pb.includes("manual ? 'manual-act' : (wantsPosture ? 'furniture' : 'tool-act')"),
    'pet_act 按动作类别过闸（0.88.1 R8-4：手动点播也走登记在册的 manual-act 出口）')
  assert.ok(pb.includes("attentionState').stateNow()"), 'pet_act 读的是同一份注意力快照')
  /* 0.88.1 R8-2：快照写入收口到唯一的 attentionRuntime（以前这段代码长在 index.js 里，
     Electron 一起才跑得起来，于是「语音开始是否真的让状态变 speaking」根本没法测）。
     这里仍然锁死「判定结果必须落进同一份快照」，并锁死 index 用的是这一个运行时。 */
  const rt = fs.readFileSync(path.join(__dirname, '../src/main/companion/attentionRuntime.js'), 'utf8')
  assert.ok(rt.includes('state.set(r)'), '注意力判定结果落进快照（唯一写入者）')
  assert.ok(idx.includes('attentionRuntime.create('), 'index 用的是这个运行时')
  assert.ok(idx.includes('state: attentionState'), '运行时写的就是 actionGate 读的那份快照')
})
