'use strict'
/**
 * 0.88.1 收尾返工（R8-b）：聊天结束/短回应结束不许把仍然有效的注意力清空
 *
 * 已复现缺陷（修复前实测）：
 *     语音开始 → speaking 正确；但 chatWiring 的 end 回调 → attentionReset()
 *     → attentionRuntime.reset() → state.clear() → 快照变 idle。
 *     于是：petBridge.speaking() === true 而 attentionState.stateNow() === 'idle'，
 *     随机自语姿态被放行。短回应结束走同一个复位入口，会误伤在途的长对话与语音。
 *
 * 本文件的规矩（与 round4-r8-voice-attention 相同）：
 *   · 不直接写 attentionState 代替生命周期接线——状态必须由
 *     「真实 chatLifecycle 事件 → chatWiring → attentionRuntime → attentionState」算出来；
 *   · 语音必须走真实 petBridge 入口（invoke('pet_say') / voiceDone），含迟到回传与兜底；
 *   · 唯一注入的是「事实」（他是否在说 / 活动投影 / 是否在休息），那是外部输入，
 *     不是被断言的状态本身。
 *
 * F01 / F04 / F05 在旧实现上必须失败（任务书硬性要求）：
 *   旧 chatWiring 的 end/brief 分支调 opt.attentionReset()（= rt.reset()，连快照一起清），
 *   新契约是 opt.attentionSettle()（= rt.settle()，只清「加戏账」+ 按事实重算快照）。
 *   测试世界两个都接上，谁被调由被测实现决定——这正是接线本身，不是绕过。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const pb = require('../src/main/petBridge')
const attention = require('../src/main/companion/attention')
const state = require('../src/main/companion/attentionState')
const runtime = require('../src/main/companion/attentionRuntime')
const voiceAttention = require('../src/main/companion/voiceAttention')
const gate = require('../src/main/companion/actionGate')
const chatLifecycle = require('../src/main/companion/chatLifecycle')
const chatWiring = require('../src/main/companion/chatWiring')

const SRC = path.join(__dirname, '..', 'src')

/** 上一条用例没播完的语音先结算掉，保证用例之间互不影响 */
function settleLeftoverVoice () {
  const s = pb.voiceStats()
  if (s.lastSpeakSeq > s.voiceDoneSeq) pb.voiceDone({ seq: s.lastSpeakSeq, reason: 'ended' })
}

/**
 * 接一套真家伙：真 chatLifecycle（含并发/幂等契约）+ 真 chatWiring + 真
 * attentionRuntime + 真 attentionState + 真 voiceAttention + 真 petBridge + 真 actionGate。
 * 只有「事实」是注入的（生产里它读 presence / activity 投影 / pet 状态）。
 */
function makeWorld () {
  settleLeftoverVoice()
  chatLifecycle.rebind({ log: () => { } }) // 干净的一段生命周期：别的用例的在途轮不残留
  state.clear()

  const facts = {
    now: Date.now(),
    userSpeaking: false,
    userTalkAgoMs: Infinity,
    generating: false,
    speaking: false,
    activity: null,
    resting: false,
    sleepQuiet: false
  }
  const acts = []       // 注意力运行时广播过的动作（「收尾意外加戏」的账）
  const resumes = []    // resumeSoon 调用（活动恢复次数）
  const voiceWhys = []  // 语音生命周期事件（voice:start / voice:done / ...）

  const rt = runtime.create({
    attention,
    state,
    facts: () => Object.assign({}, facts, {
      now: Date.now(),
      speaking: pb.speaking(),
      generating: chatLifecycle.busy()   // 与生产 chatBusy() 同口径：在途长轮算生成中
    }),
    bcastCmd: (d) => acts.push(d),
    log: () => { }
  })
  voiceAttention.wire({ petBridge: pb, pulse: (why) => { voiceWhys.push(why); return rt.pulse(why) }, log: () => { } })
  chatWiring.create({
    life: chatLifecycle,
    attentionPulse: (why) => rt.pulse(why),
    attentionSettle: () => rt.settle(),  // 新契约：清「加戏账」+ 按事实重算（不加戏）
    attentionReset: () => rt.reset(),    // 旧契约：修复前 chatWiring 只认它（F01/F04/F05 的红从这里来）
    resumeSoon: (why) => resumes.push(why),
    log: () => { }
  })

  return {
    facts, rt, acts, resumes, voiceWhys,
    busy: () => chatLifecycle.busy(),
    pendingN: () => chatLifecycle.pending().length,
    st: () => state.stateNow(),
    /** 随机自语姿态的最终裁决（真实出口同一份状态） */
    pose: () => gate.allow({ outlet: 'chatter-pose', state: state.stateNow(), at: Date.now(), now: Date.now(), signature: 'action:grp_c_01' }),
    /** 台词同步表情/手势的出口（expression 类，说话时应当放行） */
    gesture: () => gate.allow({ outlet: 'tool-act', state: state.stateNow(), at: Date.now(), now: Date.now() })
  }
}

/* ═════════════ F01/F02：聊天结束 ≠ 语音结束 ═════════════ */

test('F01 开始聊天→发出语音→聊天结束：语音仍有效时快照保持 speaking，随机姿态被拦', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  assert.equal(w.busy(), true, '在途聊天 1 轮')
  assert.equal(w.pendingN(), 1)

  const r = await pb.invoke('pet_say', { script: '这句要念给他听。' })
  assert.equal(pb.speaking(), true, '语音在播')
  assert.equal(w.st(), 'speaking', '语音开始已驱动注意力')

  const actsBefore = w.acts.length
  chatLifecycle.end(a, 'done')           // 聊天生命周期结束；语音还没播完

  assert.equal(w.busy(), false, '这轮聊天确实结束了')
  assert.equal(pb.speaking(), true, '但语音还在播')
  assert.equal(w.st(), 'speaking', '修复前：end→reset 把快照清成 idle')
  assert.equal(w.pose().ok, false, '随机姿态仍被拦')
  assert.equal(w.pose().why, 'state:speaking')
  assert.equal(w.gesture().ok, true, '台词同步手势仍放行')
  assert.equal(w.acts.length, actsBefore, '收尾不许意外广播新动作')
  assert.equal(w.resumes.length, 1, '活动恢复照常一次（这是聊天占用的释放，与注意力快照无关）')

  /* 清场：把这句语音结算掉，不给下一条用例留尾巴 */
  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(pb.speaking(), false)
})

test('F02a 语音随后结束，没有别的事：状态自然回落 idle', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  const r = await pb.invoke('pet_say', { script: '说完就没事了。' })
  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'speaking')
  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(pb.speaking(), false)
  assert.equal(w.st(), 'idle', '按事实回落，不是被谁清掉的')
  assert.equal(w.pose().ok, true, '日常微动作恢复')
})

test('F02b 语音结束，活动正在写：按事实恢复 writing', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  const r = await pb.invoke('pet_say', { script: '说完接着写。' })
  chatLifecycle.end(a, 'done')
  w.facts.activity = { status: 'running', kind: 'write', subject: '窗台上的灰' }
  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(w.st(), 'writing', '语音结束后按剩余事实重算，不是一刀切 idle')
  assert.equal(w.pose().ok, true, 'writing 不加戏，随机姿态口径照常')
})

test('F02c 语音结束，正在休息：按事实恢复 resting', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  const r = await pb.invoke('pet_say', { script: '说完接着歇。' })
  chatLifecycle.end(a, 'done')
  w.facts.resting = true
  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(w.st(), 'resting')
})

/* ═════════════ F03：语音先结束，聊天还在生成 ═════════════ */

test('F03 语音先结束、聊天仍在生成：保持 thinking，不提前 idle', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  assert.equal(w.st(), 'thinking', '生成中 → thinking')
  const r = await pb.invoke('pet_say', { script: '边想边念草稿。' })
  assert.equal(w.st(), 'speaking')

  pb.voiceDone({ seq: r.seq, reason: 'ended' })   // 语音先结束，聊天轮还没完
  assert.equal(pb.speaking(), false)
  assert.equal(w.busy(), true, '聊天还在途')
  assert.equal(w.st(), 'thinking', '语音结束按事实重算 → 仍在生成 → thinking')

  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'idle', '全部占用结束后才回落')
  assert.equal(w.resumes.length, 1, '活动恢复只发生一次')
})

/* ═════════════ F04/F05：短回应不许误伤 ═════════════ */

test('F04 长对话进行中插入短回应：短回应结束不清长对话状态', () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')          // 长对话
  assert.equal(w.busy(), true)
  assert.equal(w.st(), 'thinking')

  chatLifecycle.begin('assistant', { brief: true })   // 插入一声短回应
  assert.equal(w.busy(), true, '短回应不占忙碌，长轮照旧')

  const actsBefore = w.acts.length
  chatLifecycle.end(0, 'done')                        // 短回应结束

  assert.equal(w.busy(), true, '长对话占用仍在（在途 1 轮）')
  assert.equal(w.pendingN(), 1)
  assert.equal(w.st(), 'thinking', '修复前：短回应 end→reset 把快照清成 idle')
  assert.equal(w.resumes.length, 0, '短回应没占用活动，不许触发恢复')
  assert.equal(w.acts.length, actsBefore, '短回应收尾不许额外加戏')

  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'idle')
  assert.equal(w.resumes.length, 1, '恢复只属于长对话结束那次')
})

test('F05 语音进行中短回应结束：不清掉 speaking', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '我正在念一段长一点的台词。' })
  assert.equal(pb.speaking(), true)
  assert.equal(w.st(), 'speaking')

  chatLifecycle.begin('assistant', { brief: true })
  chatLifecycle.end(0, 'done')                        // 短回应来了又走，语音没停

  assert.equal(pb.speaking(), true, '语音占用与短回应无关')
  assert.equal(w.st(), 'speaking', '修复前：短回应 end→reset 清掉 speaking')
  assert.equal(w.pose().ok, false)
  assert.equal(w.pose().why, 'state:speaking')
  assert.equal(w.resumes.length, 0, '短回应结束不许触发活动恢复')

  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(w.st(), 'idle')
})

/* ═════════════ F06：两轮聊天交错结束 ═════════════ */

test('F06 A、B 两轮交错结束：任一有效占用仍存在时不提前恢复', () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  const b = chatLifecycle.begin('assistant')
  assert.equal(w.busy(), true)
  assert.equal(w.pendingN(), 2)

  chatLifecycle.end(b, 'done')            // B 先结束，A 还在生成
  assert.equal(w.busy(), true, 'A 仍在途')
  assert.equal(w.pendingN(), 1)
  assert.equal(w.st(), 'thinking', '剩余事实重算：仍在生成')
  assert.equal(w.resumes.length, 0, '不许提前恢复活动')

  chatLifecycle.end(a, 'done')            // A 才是最后一条
  assert.equal(w.busy(), false)
  assert.equal(w.st(), 'idle')
  assert.equal(w.resumes.length, 1, '整段只恢复一次')
})

/* ═════════════ F07：旧语音结束回调迟到 ═════════════ */

test('F07 新语音已开始、旧语音结束回调迟到：新语音状态不受影响', async () => {
  const w = makeWorld()
  const first = await pb.invoke('pet_say', { script: '第一句。' })
  const second = await pb.invoke('pet_say', { script: '第二句。' })
  assert.ok(second.seq > first.seq)
  assert.equal(w.st(), 'speaking')

  const staleBefore = pb.voiceStats().staleVoiceDone
  const actsBefore = w.acts.length
  const accepted = pb.voiceDone({ seq: first.seq, reason: 'ended' })   // 迟到的旧回传

  assert.equal(accepted, false, '被判为迟到，不当成当前句结束')
  assert.equal(pb.voiceStats().staleVoiceDone, staleBefore + 1)
  assert.equal(pb.speaking(), true, '新句仍在播')
  assert.equal(w.st(), 'speaking', '注意力没被旧事件改掉')
  assert.equal(w.acts.length, actsBefore, '迟到事件不触发重算、不加戏')

  pb.voiceDone({ seq: second.seq, reason: 'ended' })
  assert.equal(w.st(), 'idle')
})

/* ═════════════ F08：打断 / 失败 / 超时 ═════════════ */

test('F08a 语音被打断：释放语音占用，按剩余事实重算', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '说到一半被他开口打断。' })
  assert.equal(w.st(), 'speaking')
  pb.voiceDone({ seq: r.seq, interrupted: true, reason: 'interrupt' })
  assert.equal(pb.speaking(), false, '语音占用已释放')
  assert.equal(w.st(), 'idle', '没有别的占用 → idle（事实计算结果）')
  assert.equal(w.pose().ok, true)
})

test('F08b 语音播放失败：按失败收场，状态恢复', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '合成失败的一句。' })
  pb.voiceDone({ seq: r.seq, reason: 'error' })
  assert.equal(pb.speaking(), false)
  assert.equal(pb.voiceStats().lastEvent.type, 'fail', '失败与正常播完分开记账')
  assert.equal(w.st(), 'idle')
})

test('F08c 语音回传丢失：90 秒兜底后按剩余事实重算（不永久卡 speaking）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  await pb.invoke('pet_say', { script: '这句永远等不到回传。' })
  assert.equal(w.st(), 'speaking')
  assert.equal(pb.speaking(), true)

  t.mock.timers.tick(pb.VOICE_HARD_TIMEOUT_MS + 100)
  assert.equal(pb.speaking(), false, '兜底到点，语音按结束处理')
  assert.equal(pb.voiceStats().lastEvent.type, 'timeout')
  assert.equal(w.st(), 'thinking', '聊天轮还在途 → 按事实是 thinking，不是 idle')
  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'idle')
})

/* ═════════════ F09：纯字幕回复 ═════════════ */

test('F09 纯字幕回复结束：不制造 speaking，不遗留占用', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  await pb.invoke('pet_say', { script: '只显示字幕，不出声。', speech: false })
  assert.equal(pb.speaking(), false, '不出声就不算正在说')
  assert.ok(!w.voiceWhys.includes('voice:start'), '没有发语音开始事件')
  assert.equal(w.st(), 'thinking', '字幕期注意力跟着聊天轮走')

  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'idle', '结束按事实回落，没有任何残留 speaking')
  assert.equal(w.busy(), false)
  assert.equal(w.pendingN(), 0, '不遗留在途占用')
  assert.equal(w.resumes.length, 1)
  assert.equal(w.pose().ok, true, '随机微动作恢复')
})

/* ═════════════ F10：重复结束 / 重复回调 ═════════════ */

test('F10 连续多次结束或重复回调：幂等，无重复恢复、无额外动作', () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  chatLifecycle.end(a, 'done')
  const resumesAfterFirst = w.resumes.length
  const actsAfterFirst = w.acts.length
  assert.equal(w.st(), 'idle')

  const again = chatLifecycle.end(a, 'done')      // 同一轮重复回调
  assert.equal(again.ok, true)
  assert.equal(again.duplicate, true, '生命周期判为重复回调')
  assert.equal(w.resumes.length, resumesAfterFirst, '不重复恢复')
  assert.equal(w.acts.length, actsAfterFirst, '不额外加戏')
  assert.equal(w.st(), 'idle', '状态不被重复回调扰动')

  /* 两声短回应先后结束，也各只结算自己 */
  chatLifecycle.begin('assistant', { brief: true })
  chatLifecycle.begin('assistant', { brief: true })
  chatLifecycle.end(0, 'done')
  chatLifecycle.end(0, 'done')
  assert.equal(w.resumes.length, resumesAfterFirst, '短回应结束永不触发恢复')
  assert.equal(w.acts.length, actsAfterFirst)
})

/* ═════════════ F11：角色切换后旧回调返回 ═════════════ */

test('F11 角色切换后旧回调返回：不污染新角色注意力', () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  assert.equal(w.st(), 'thinking')

  /* 生产接线（见 S4 静态断言）：switchRole = chatLife.reset + attentionReset（硬清空） */
  chatLifecycle.reset('role-switch')
  w.rt.reset()
  assert.equal(w.st(), 'idle', '切角色后快照整体作废——这是明确入口，不是普通收尾')

  const actsBefore = w.acts.length
  const late = chatLifecycle.end(a, 'done')       // 旧角色的迟到回调
  assert.equal(late.ok, false, '旧轮次认不出（no-turn）')
  assert.equal(late.error, 'no-turn')
  assert.equal(w.resumes.length, 0, '不给新角色触发续接')
  assert.equal(w.acts.length, actsBefore, '迟到回调不产生任何动作')
  assert.equal(w.st(), 'idle', '新角色的注意力不被旧回调改写')
})

/* ═════════════ F12：全部占用结束 ═════════════ */

test('F12 所有对话与语音确实结束：状态自然回落，日常微动作恢复', async () => {
  const w = makeWorld()
  const a = chatLifecycle.begin('companion')
  const r = await pb.invoke('pet_say', { script: '最后一句。' })
  chatLifecycle.end(a, 'done')
  assert.equal(w.st(), 'speaking', '语音还在，快照跟着语音')

  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(pb.speaking(), false)
  assert.equal(w.busy(), false)
  assert.equal(w.pendingN(), 0)
  assert.equal(w.st(), 'idle', '所有占用结束后回落 idle（事实计算，不是默认值）')
  assert.equal(w.pose().ok, true, '日常微动作恢复')
  assert.equal(w.resumes.length, 1, '活动恢复恰好一次')
})

/* ═════════════ 静态锁：接线契约 ═════════════ */

test('S1 静态：宿主把 attentionSettle 接进 chatWiring，并从统一注册表导出', () => {
  const idx = fs.readFileSync(path.join(SRC, 'main', 'companion', 'index.js'), 'utf8')
  assert.ok(/function attentionSettle \(\)/.test(idx), '宿主有 attentionSettle 入口')
  assert.ok((idx.match(/attentionSettle/g) || []).length >= 3, '定义 + 接进 chatWiring + 注册表导出，缺一不可')
})

test('S2 静态：chatWiring 的结束路径只走 attentionSettle（旧写法 opt.attentionReset && … 必须消失）', () => {
  const wiring = fs.readFileSync(path.join(SRC, 'main', 'companion', 'chatWiring.js'), 'utf8')
  assert.ok(/opt\.attentionSettle/.test(wiring), '结束路径使用 attentionSettle')
  assert.ok(!/opt\.attentionReset && opt\.attentionReset/.test(wiring), '旧的「end 一律硬清空」写法必须不存在')
})

test('S3 静态：attentionRuntime.settle 只清「加戏账」+ 按事实重算，不碰 state.clear', () => {
  const src = fs.readFileSync(path.join(SRC, 'main', 'companion', 'attentionRuntime.js'), 'utf8')
  const head = src.indexOf('function settle')
  const tail = src.indexOf('function peek')
  assert.ok(head > 0 && tail > head, 'settle 存在')
  const body = src.slice(head, tail)
  assert.ok(/refresh\(\)/.test(body), '收尾重算走不附带动作的 refresh 路径')
  assert.ok(!/state\.clear/.test(body), '收尾不许把快照清成默认值——idle 必须是算出来的')
})

test('S4 静态：切换角色同时丢弃在途聊天（F11 的真实接线，不只是清快照）', () => {
  const assistant = fs.readFileSync(path.join(SRC, 'main', 'assistant', 'index.js'), 'utf8')
  assert.ok(/chatLife\.reset\('role-switch'\)/.test(assistant), '旧角色的在途轮次要作废，否则迟到 end 还会续接/占用')
})
