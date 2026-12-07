'use strict'
/**
 * 0.88.1（第三轮返工复审 R8-4）动作出口最终清点
 *
 * 复审指出的实情：裁决函数写得很细，但「动作真的发出去的地方」没有清单，
 * 于是新加一条就是悄悄绕过；而且 0.88.0 的 `allow()` 遇到未知出口**默认放行**
 * （`ok:true, why:'unknown-outlet'`），等于给任何新调用点一张免检通行证。
 *
 * 这里锁三件事：
 *   ① 登记表（actionSites.SITES）与源码里真实存在的派发调用点逐一对齐，数量不符即失败；
 *   ② 每个出口都把「状态来源 / 序号 / 产生时刻口径 / TTL / 阻断状态 / 去重策略」写明；
 *   ③ 未知出口拒绝；手动出口必须显式声明 manual（保留用户点播权限，但不是免检）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const gate = require('../src/main/companion/actionGate')
const state = require('../src/main/companion/attentionState')
const sites = require('../src/main/companion/actionSites')
const runtime = require('../src/main/companion/attentionRuntime')
const attention = require('../src/main/companion/attention')
const pb = require('../src/main/petBridge')

const SRC = path.join(__dirname, '..', 'src')
const T = 1_700_000_000_000

/* ═════════════ 1. 登记表 vs 源码 ═════════════ */

test('R8-4-1 动作派发调用点全部登记：源码数量与登记表一致', () => {
  const actual = sites.scan(SRC)
  const byFile = Object.create(null)
  for (const a of actual) byFile[a.file] = a.count

  const declared = Object.create(null)
  for (const s of sites.SITES) declared[s.file] = (declared[s.file] || 0) + s.count

  /* 未登记就派发动作的文件 → 失败（这就是「新增调用点没声明类别」） */
  const undeclared = Object.keys(byFile).filter((f) => !declared[f])
  assert.deepEqual(undeclared, [], '有文件在派发动作却没有登记：' + undeclared.join('、'))

  /* 数量对不上（少了/多了）→ 失败 */
  for (const f of Object.keys(declared)) {
    assert.equal(byFile[f], declared[f],
      f + ' 的动作派发点数量变了：源码 ' + (byFile[f] || 0) + ' 处，登记表 ' + declared[f] + ' 处')
  }
})

test('R8-4-2 每条登记都能在源码里定位到，且出口已在裁决表注册', () => {
  for (const s of sites.SITES) {
    const abs = path.join(path.dirname(SRC), s.file)
    const src = fs.readFileSync(abs, 'utf8')
    assert.ok(src.includes(s.pattern), s.file + ' 里找不到登记片段：' + s.pattern)
    assert.ok(gate.OUTLETS[s.outlet], s.id + ' 的出口 ' + s.outlet + ' 不在 actionGate 登记表里')
    assert.ok(s.note && s.note.length > 4, s.id + ' 要写明这个出口是干什么的')
  }
})

/* ═════════════ 2. 出口六件事要答得上 ═════════════ */

test('R8-4-3 每个出口都写明状态来源/序号/产生时刻/TTL/阻断状态/去重策略', () => {
  const list = gate.describeOutlets()
  assert.ok(list.length >= 7, '出口数量：' + list.length)
  for (const o of list) {
    assert.ok(o.label, o.id + ' 有中文说明')
    assert.ok(o.kind, o.id + ' 有类别')
    assert.ok(['attentionState', 'renderer-local'].includes(o.stateSource), o.id + ' 写明状态来源：' + o.stateSource)
    assert.ok(o.seq, o.id + ' 写明序号口径')
    assert.ok(o.atMeaning, o.id + ' 写明「at 是哪一刻」')
    assert.ok(Number.isFinite(o.ttlMs), o.id + ' 写明 TTL')
    assert.ok(Array.isArray(o.blockStates), o.id + ' 写明阻断状态')
    assert.ok(Number.isFinite(o.dedupeMs), o.id + ' 写去重窗口')
  }
})

test('R8-4-4 补演窗口与真实行为一致（8 秒），不是登记表自己好看', () => {
  const restore = gate.OUTLETS.restore
  assert.equal(restore.ttlMs, 8000, '渲染层 replaySuspendActs 的真实窗口是 8 秒')
  const renderer = fs.readFileSync(path.join(SRC, 'renderer/overlay/pet.js'), 'utf8')
  assert.ok(/suspendActsAt\s*>\s*8000/.test(renderer), '渲染层确实按 8 秒判过期')
  /* 过期一秒就作废 */
  assert.equal(gate.allow({ outlet: 'restore', state: 'idle', at: T, now: T + 9000 }).why, 'stale')
  assert.equal(gate.allow({ outlet: 'restore', state: 'idle', at: T, now: T + 5000 }).ok, true)
})

/* ═════════════ 3. 未知出口不再放行 ═════════════ */

test('R8-4-5 未知出口一律拒绝（0.88.0 这里默认放行，等于免检通道）', () => {
  const r = gate.allow({ outlet: 'nope', state: 'idle', at: T, now: T })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'unknown-outlet')
  assert.equal(r.known, false)
  /* 连 idle 都不放行：不是「状态允许」的问题，是这个出口根本没登记 */
  assert.equal(gate.allow({ outlet: '', state: 'idle' }).ok, false)
})

test('R8-4-6 手动点播出口：照播，但必须显式声明 manual', () => {
  const noFlag = gate.allow({ outlet: 'manual-act', state: 'speaking', at: T, now: T })
  assert.equal(noFlag.ok, false)
  assert.equal(noFlag.why, 'manual-not-declared')

  const manual = gate.allow({ outlet: 'manual-act', state: 'speaking', at: T, now: T, manual: true })
  assert.equal(manual.ok, true, '用户亲手点的动作照播（既有权限语义不变）')
  assert.equal(manual.why, 'manual')
})

test('R8-4-6b 真实 pet_act 手动路径：带 manual 时在说话期间也能播，且不谎报被拦', async () => {
  state.clear()
  state.set({ state: 'speaking', rank: 7, why: 'speaking', acts: [] })
  const r = await pb.invoke('pet_act', { actions: ['举手'], manual: true })
  assert.ok(!r.blocked, '手动点播没被拦：' + String(r.blocked || ''))
  assert.ok(Array.isArray(r.played))
  state.clear()
})

/* ═════════════ 4. 状态变更后清缓存 ═════════════ */

test('R8-4-7 换角色 / 进游戏 / 退游戏都会清注意力快照（源码接线 + 行为）', () => {
  const assistant = fs.readFileSync(path.join(SRC, 'main/assistant/index.js'), 'utf8')
  const gameMode = fs.readFileSync(path.join(SRC, 'main/gameMode.js'), 'utf8')
  assert.ok(/attentionReset\(\)/.test(assistant), '换角色要清快照')
  assert.ok((gameMode.match(/attentionReset\(\)/g) || []).length >= 2, '进游戏与退游戏各清一次')

  /* 行为：清完之后就是 idle，不会把上一个角色的 speaking 带过来 */
  state.set({ state: 'speaking', rank: 7, why: 'speaking', acts: [] })
  const rt = runtime.create({ attention, state, facts: () => ({ now: T, userSpeaking: false, generating: false, speaking: false }) })
  rt.reset()
  assert.equal(state.stateNow(), 'idle')
})

test('R8-4-8 语音被中断后重算（不是留着 speaking）', () => {
  const rt = runtime.create({
    attention,
    state,
    facts: () => ({ now: T, userSpeaking: false, generating: false, speaking: false, activity: null })
  })
  state.set({ state: 'speaking', rank: 7, why: 'speaking', acts: [] })
  const r = rt.pulse('voice:interrupt')
  assert.equal(r.state, 'idle')
  assert.equal(state.stateNow(), 'idle')
})

/* ═════════════ 5. 注意力姿态出口的唯一性 ═════════════ */

test('R8-4-9 注意力姿态只由 attentionRuntime 发出，且同一状态不重复加戏', () => {
  const src = fs.readFileSync(path.join(SRC, 'main/companion/attentionRuntime.js'), 'utf8')
  assert.ok(src.includes("kind: 'act'"), '注意力姿态在这一处发出')
  const others = sites.scan(SRC).filter((x) => x.file !== 'src/main/companion/attentionRuntime.js')
  for (const o of others) {
    const body = fs.readFileSync(path.join(path.dirname(SRC), o.file), 'utf8')
    assert.ok(!/source:\s*'attention:/.test(body), o.file + ' 不应自己发注意力姿态')
  }
  /* 判定为 listening → 允许 nod；同状态再来一次 → same-state 拦住 */
  const rt = runtime.create({
    attention,
    state,
    facts: () => ({ now: T, userSpeaking: true, generating: false, speaking: false }),
    bcastCmd: () => { }
  })
  const first = rt.pulse('t1')
  assert.equal(first.state, 'listening')
  assert.ok(first.acts.includes('nod'))
  const second = rt.pulse('t2')
  assert.equal(second.state, 'listening', '状态还在 listening')
  assert.deepEqual(rt.peek().lastActed, 'listening', '第一次已经加过戏')
})
