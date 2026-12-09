'use strict'
/**
 * 0.88.1（第三轮返工复审 R8-2）语音生命周期必须驱动注意力状态
 *
 * 已复现缺陷（修复前实测）：
 *     petBridge.speaking() === true
 *     attentionState.stateNow() === 'idle'
 *     actionGate.allow(chatter-pose) === allowed
 * 原因：动作出口读 attentionState，但它只由 attentionPulse / attentionLineNow 写；
 * 语音开始只更新了 petBridge 的序号与时间。0.88.0 的单测「给 actionGate 一个
 * speaking 状态会拦随机姿态」只证明了裁决函数，没证明真实入口接上了。
 *
 * 本文件的规矩：**不直接写 attentionState**。状态必须由「真实语音发送入口 →
 * petBridge 语音生命周期 → 注意力重算（attention.decide）」算出来。
 * 唯一注入的东西是「事实」（他是否在说 / 她是否在生成 / 手上在做什么），
 * 那本来就是外部输入，不是被断言的状态本身。
 *
 * 宿主路径说明：桌面回复（sayProactive）、自语（chatterBody）、游戏开场白
 * 最终都汇到 `petBridge.invoke('pet_say')`。所以这里既跑三种真实调用形态，
 * 也静态锁死「说话只能走这个入口」，防止将来新增宿主直接 bcast 绕过生命周期。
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

const SRC = path.join(__dirname, '..', 'src')

/** 上一条用例没播完的语音先结算掉，保证用例之间互不影响 */
function settleVoice () {
  const s = pb.voiceStats()
  if (s.lastSpeakSeq > s.voiceDoneSeq) pb.voiceDone({ seq: s.lastSpeakSeq, reason: 'ended' })
}

/**
 * 接一套真家伙：真 attention.decide + 真 attentionState + 真 petBridge 事件 + 真裁决。
 * 只有「事实来源」是这里给的（生产环境它读 chatBusy / presence / 活动投影）。
 */
function makeWorld () {
  settleVoice()
  const facts = {
    now: Date.now(),
    userSpeaking: false,
    userTalkAgoMs: Infinity,
    generating: false,
    activity: null,
    resting: false,
    sleepQuiet: false
  }
  const seen = []
  const acts = []
  const rt = runtime.create({
    attention,
    state,
    facts: () => Object.assign({}, facts, { now: Date.now(), speaking: pb.speaking() }),
    bcastCmd: (d) => acts.push(d),
    log: () => { }
  })
  state.clear()
  const wired = voiceAttention.wire({
    petBridge: pb,
    pulse: (why) => { seen.push(why); return rt.pulse(why) },
    log: () => { }
  })
  return {
    facts, rt, seen, acts, wired,
    /** 换事实并重算一次（模拟「他开口了」「开始生成了」这类真实事件） */
    set (patch) { Object.assign(facts, patch); return rt.pulse('test:' + Object.keys(patch).join(',')) },
    st () { return state.stateNow() }
  }
}

/* ═════════════ 1. 真实发送入口 → speaking → 随机姿态被拒 ═════════════ */

test('R8-2-1 清空快照后经真实入口说要朗读的句子：注意力进 speaking，随机姿态被拒', async () => {
  const w = makeWorld()
  assert.deepEqual(w.wired, true, '语音生命周期接上了')
  assert.equal(w.st(), 'idle', '起点确实是 idle（修复前这里会一直停在 idle）')

  const r = await pb.invoke('pet_say', { script: '这条要念出来。' })
  assert.equal(pb.speaking(), true, '语音在播')
  assert.equal(w.st(), 'speaking', '注意力跟着语音变成 speaking（修复前这里是 idle）')
  assert.ok(w.seen.includes('voice:start'), '生命周期事件真的发出来了')

  const pose = gate.allow({ outlet: 'chatter-pose', state: w.st(), at: Date.now(), now: Date.now() })
  assert.equal(pose.ok, false, '随机姿态被拦')
  assert.equal(pose.why, 'state:speaking')

  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(pb.speaking(), false)
})

/* ═════════════ 2. 纯字幕句 ═════════════ */

test('R8-2-2 纯字幕句（speech:false）不进 speaking，也不遗留忙碌注意力', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '只看不念。', speech: false })
  assert.equal(pb.speaking(), false, '不出声就不算「正在说」')
  assert.equal(w.st(), 'idle', '不遗留 speaking/thinking')
  assert.ok(!w.seen.includes('voice:start'), '没有发语音开始事件')
  assert.equal(gate.allow({ outlet: 'chatter-pose', state: w.st(), at: Date.now(), now: Date.now() }).ok, true, '随机姿态照常')
  assert.equal(r.said, '只看不念。')
})

/* ═════════════ 3. 结束后按当前事实重算，不是无条件 idle ═════════════ */

test('R8-2-3a 语音结束：正在生成 → thinking，不许一刀切成 idle', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '说完这句就去想。' })
  assert.equal(w.st(), 'speaking')
  w.facts.generating = true                 // 他刚说完，她正在组织回应
  pb.voiceDone({ seq: r.seq, reason: 'ended' })
  assert.equal(pb.speaking(), false)
  assert.equal(w.st(), 'thinking', '按事实重算成 thinking')
})

test('R8-2-3b 语音结束：他还在说 → listening', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '你先说。' })
  w.facts.userSpeaking = true
  pb.voiceDone({ seq: r.seq })
  assert.equal(w.st(), 'listening')
})

test('R8-2-3c 语音结束：没有任何别的事 → idle（正常回落）', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '说完了。' })
  pb.voiceDone({ seq: r.seq })
  assert.equal(w.st(), 'idle')
})

/* ═════════════ 4. 旧 seq 的迟到回传 ═════════════ */

test('R8-2-4 旧句的结束回传迟到：不覆盖新句的 speaking 状态', async () => {
  const w = makeWorld()
  const first = await pb.invoke('pet_say', { script: '第一句。' })
  const second = await pb.invoke('pet_say', { script: '第二句。' })
  assert.ok(second.seq > first.seq)
  assert.equal(w.st(), 'speaking')

  const before = pb.voiceStats().staleVoiceDone
  const seenBefore = w.seen.length
  const accepted = pb.voiceDone({ seq: first.seq, reason: 'ended' })   // 迟到的旧回传

  assert.equal(accepted, false, '被判定为迟到，不当成当前句的结束')
  assert.equal(pb.voiceStats().staleVoiceDone, before + 1)
  assert.equal(pb.speaking(), true, '新句仍在播')
  assert.equal(w.st(), 'speaking', '注意力没被旧事件改掉')
  assert.equal(w.seen.length, seenBefore, '迟到事件不触发重算')

  /* 当前句真正结束才回落 */
  pb.voiceDone({ seq: second.seq })
  assert.equal(w.st(), 'idle')
})

/* ═════════════ 5. 被打断 / 失败 / 丢失 / 兜底 ═════════════ */

test('R8-2-5a 被打断：状态恢复，且记下「这句没播完」', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '说到一半被打断。' })
  assert.equal(w.st(), 'speaking')
  pb.voiceDone({ seq: r.seq, interrupted: true, reason: 'interrupt' })
  assert.equal(w.st(), 'idle')
  assert.equal(pb.wasInterrupted(r.seq), true, '旧口径（多句独白靠它判断别念下一句）也保住了')
})

test('R8-2-5b 播放失败：按失败收场，状态照样恢复', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '合成失败的一句。' })
  pb.voiceDone({ seq: r.seq, reason: 'error' })
  assert.equal(pb.speaking(), false)
  assert.equal(w.st(), 'idle')
  assert.equal(pb.voiceStats().lastEvent.type, 'fail', '失败与正常播完分开记账')
})

test('R8-2-5c voice-done 丢失：90 秒兜底后状态恢复（不永远卡在 speaking）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const w = makeWorld()
  await pb.invoke('pet_say', { script: '这句永远等不到回传。' })
  assert.equal(w.st(), 'speaking')
  assert.equal(pb.speaking(), true)

  t.mock.timers.tick(pb.VOICE_HARD_TIMEOUT_MS + 100)
  assert.equal(pb.speaking(), false, '兜底到点，语音按结束处理')
  assert.equal(pb.voiceStats().lastEvent.type, 'timeout')
  assert.equal(w.st(), 'idle', '注意力跟着恢复，不会永远停在 speaking')
})

/* ═════════════ 6. 台词同步动作放行，随机姿态被拦 ═════════════ */

test('R8-2-6 说话期间：台词同步手势走真实出口照常播，随机姿态被拒且给出原因', async () => {
  const w = makeWorld()
  await pb.invoke('pet_say', { script: '边说边做一个动作。' })
  assert.equal(w.st(), 'speaking')

  /* 台词同步的表情/手势：expression 类，说话时允许 */
  const expr = gate.allow({ outlet: 'tool-act', state: w.st(), at: Date.now(), now: Date.now() })
  assert.equal(expr.ok, true, '不能因为「正在说」就把所有动作清空')

  /* 真实出口：pet_act 在 speaking 下不被过度拦截（工具动作属于 expression） */
  const played = await pb.invoke('pet_act', { actions: ['举手'] })
  assert.ok(played, 'pet_act 有结果返回')
  assert.ok(!played.blocked, '台词手势没被误拦：' + String(played.blocked || ''))

  /* 同一份状态喂给随机姿态出口 → 必须被拦，且原因可核对 */
  const ambient = gate.allow({ outlet: 'chatter-pose', state: w.st(), at: Date.now(), now: Date.now(), signature: 'action:grp_c_01' })
  assert.equal(ambient.ok, false)
  assert.equal(ambient.why, 'state:speaking')
  assert.equal(ambient.outlet, 'chatter-pose')
})

test('R8-2-6b 他在说话时（listening）：真实 pet_act 出口会拦下「坐下」这类持续姿态并说明原因', async () => {
  const w = makeWorld()
  w.set({ userSpeaking: true })
  assert.equal(w.st(), 'listening')
  const r = await pb.invoke('pet_act', { actions: ['坐会儿'] })
  assert.equal(r.blocked, 'state:listening', '真实出口用的是真实注意力状态')
  assert.deepEqual(r.played, [])
})

/* ═════════════ 7. 三条真实宿主调用形态 ═════════════ */

test('R8-2-7a 宿主一 · 桌面回复形态（sayProactive 的调用参数）→ speaking', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '回复他这句话。', speech: true, vol: 0.9 })
  assert.equal(w.st(), 'speaking')
  pb.voiceDone({ seq: r.seq })
})

test('R8-2-7b 宿主二 · 自语/嘀咕形态（dmHold + 低音量）→ speaking', async () => {
  const w = makeWorld()
  const r = await pb.invoke('pet_say', { script: '嗯…这行字写得有点意思。', speech: true, vol: 0.35, dmHold: true })
  assert.equal(w.st(), 'speaking')
  pb.voiceDone({ seq: r.seq })
})

test('R8-2-7c 宿主三 · assistant 工具层（模型主动开口 pet_say）→ speaking', async () => {
  const w = makeWorld()
  /* 真 ESM 工具注册表 + 真宿主桥（与 main/assistant/index.js 里 setPetBridge 的接法一致） */
  const tools = await import('../src/assistant/core/tools/registry.js')
  const petTool = await import('../src/assistant/core/tools/pet.js')
  petTool.setPetBridge((name, args) => pb.invoke(name, args))
  tools.setGate(() => true)

  const out = await tools.exec('pet_say', { script: '我主动开口说一句。' })
  assert.equal(out.ok, true, '工具调用成功')
  assert.ok(out.result && out.result.seq, '工具真的把话发出去了')
  assert.equal(w.st(), 'speaking', '从模型工具入口进来也走同一条注意力路径')
  pb.voiceDone({ seq: out.result.seq })
})

/* ═════════════ 8. 防绕过：说话只能走 pet_say 入口 ═════════════ */

test('R8-2-8 静态：除 petBridge 外没有别处直接广播 say（绕过生命周期就是把状态留在 idle）', () => {
  const offenders = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name)
      const st = fs.statSync(abs)
      if (st.isDirectory()) { walk(abs); continue }
      if (!/\.js$/.test(name)) continue
      if (abs.endsWith(path.join('main', 'petBridge.js'))) continue
      const src = fs.readFileSync(abs, 'utf8')
      if (/kind:\s*['"]say['"]/.test(src)) offenders.push(path.relative(SRC, abs))
    }
  }
  walk(path.join(SRC, 'main'))
  assert.deepEqual(offenders, [], '发现直接 bcast say 的文件：' + offenders.join(', '))
})

test('R8-2-8b 静态：三条宿主路径仍然汇到 petBridge.invoke(\'pet_say\')', () => {
  const index = fs.readFileSync(path.join(SRC, 'main', 'companion', 'index.js'), 'utf8')
  const gm = fs.readFileSync(path.join(SRC, 'main', 'gameMode.js'), 'utf8')
  assert.ok(/invoke\('pet_say'/.test(index), 'companion/index.js 走 pet_say')
  assert.ok(/invoke\('pet_say'/.test(gm), 'gameMode.js 走 pet_say')
  /* 自语与主动表达都在 index.js 里，各至少一处 */
  assert.ok((index.match(/invoke\('pet_say'/g) || []).length >= 2, '主动表达与自语各有一条 pet_say 出口')
})
