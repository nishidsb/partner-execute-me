'use strict'
/**
 * 0.86.0（第二轮 A2）聊天生命周期：真实入口 → 活动让位 → 生成结束 → 恢复
 *
 * 修复前的失败形态：让位/续接只挂在 companion 链的 genAbort 上；
 * 常用 assistant 入口（桌面聊天窗 + 手机）与 QQ 都不经过它，
 * 「她正在写手记时他发消息，活动不暂停，聊完也不续接」。
 *
 * 这里不用「另写一份仿制接线」：chatWiring.create 就是宿主调的那一份，
 * stageRunner 是真的，userBusy 直接读 chatLife.busy()。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const chatLife = require('../src/main/companion/chatLifecycle')
const chatWiring = require('../src/main/companion/chatWiring')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

const T = 1_700_000_000_000

function freshLife () {
  chatLife.rebind({ now: () => T, log: () => { } })
  return { life: chatLife }   // rebind 返回的是实例；事件注册在模块对象上
}

/* ---------------- 生命周期本身 ---------------- */

test('A2-1 begin → busy；end(done) → 释放 + 允许续接', () => {
  freshLife()
  const id = chatLife.begin('assistant')
  assert.equal(chatLife.busy(), true)
  assert.equal(chatLife.current().via, 'assistant')
  const r = chatLife.end(id, 'done')
  assert.equal(r.ok, true)
  assert.equal(r.resume, true)
  assert.equal(chatLife.busy(), false)
})

test('A2-2 结果语义：cancelled 可续接；failed / triaged 只释放', () => {
  freshLife()
  for (const [result, resume] of [['cancelled', true], ['failed', false], ['triaged', false], ['done', true]]) {
    const id = chatLife.begin('assistant')
    const r = chatLife.end(id, result)
    assert.equal(r.resume, resume, result)
    assert.equal(chatLife.busy(), false, result + ' 之后必须释放')
  }
  // 未知结果按 done 处理（不把异常当失败把活动永久卡住）
  const id = chatLife.begin('x')
  assert.equal(chatLife.end(id, 'weird').result, 'done')
})

test('A2-3 并发：A 轮结束时 B 轮还在生成，忙碌不能被清掉', () => {
  freshLife()
  const a = chatLife.begin('companion')
  const b = chatLife.begin('assistant')      // 他连发两条，两条都在途
  assert.equal(chatLife.busy(), true)
  const ra = chatLife.end(a, 'done')
  /* 0.88.0 R3 改判：A 结束是**合法**的（这条轮次确实在跑），只是不许放开忙碌、
     也不许续接——旧实现返回 stale-turn，是「对的结果、错的理由」；
     真正会出错的是反序（B 先结束），见 round4-r3 的用例。 */
  assert.equal(ra.ok, true)
  assert.equal(ra.resume, false, '还有轮在途，不能续接')
  assert.equal(ra.pending, 1)
  assert.equal(chatLife.busy(), true, '活动继续保持让位')
  const rb = chatLife.end(b, 'done')
  assert.equal(rb.ok, true)
  assert.equal(rb.resume, true, '最后一条结束才允许续接')
  assert.equal(chatLife.busy(), false)
})

test('A2-4 没有在途轮次时 end 不抛错、不误放开', () => {
  freshLife()
  const r = chatLife.end(1, 'done')
  assert.deepEqual(r, { ok: false, error: 'no-turn' })
  assert.equal(chatLife.busy(), false)
})

/* ---------------- 真 stageRunner：真实事件链让位与恢复 ---------------- */

function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-a2-')) }
function stubStage () {
  return { start () { }, done () { }, thinking () { }, scene () { }, fileView () { }, appendText () { }, line () { } }
}
function makeRunner (ws) {
  return stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: () => { },
    stage: stubStage(),
    llm: null,
    llmCfg: () => null,
    wsDir: () => ws,
    spaceDir: () => path.join(ws, 'her-space'),
    say: async () => null,
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => T,
    sleep: async () => { },
    pickScene: () => 'daze',
    userBusy: () => chatLife.busy(),        // 和宿主同一份判定
    activity,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
}

test('A2-5 他用 assistant 入口发消息 → 正在进行的活动暂停；聊完 → 回到可续接', async () => {
  const { life } = freshLife()
  const ws = tmpWs()
  const d = makeRunner(ws)
  const resumed = []
  const w = chatWiring.create({
    life,
    attentionPulse: () => { },
    attentionReset: () => { },
    resumeSoon: (why) => { const ok = d.resumeSoon(why); resumed.push({ why, ok }); return ok },
    log: () => { }
  })
  try {
    // 第 1 场：他不在说话，活动正常跑
    await d.runSession()
    assert.equal(activity.current(ws).status, 'done')

    // 第 2 场：生成中途他开口（assistant 入口 begin）
    const turn = life.begin('assistant')
    await d.runSession()
    const p = activity.current(ws)
    assert.equal(p.status, 'paused')
    assert.equal(p.pauseWhy, 'user-talking', '活动让位给对话')
    assert.equal(life.busy(), true, '生成还没结束')

    life.end(turn, 'done')
    assert.equal(life.busy(), false)
    assert.equal(resumed.length, 1, '聊完只续接一次')
    assert.equal(resumed[0].why, 'chat-done')
    assert.equal(resumed[0].ok, true, '被对话打断的暂停可以提前')
  } finally { w.detach() }
})

test('A2-6 模型失败：活动必须释放让位，但不许假装「聊完了」去续接', async () => {
  const { life } = freshLife()
  const ws = tmpWs()
  const d = makeRunner(ws)
  const resumed = []
  const w = chatWiring.create({
    life, attentionPulse: () => { }, attentionReset: () => { },
    resumeSoon: (why) => { const ok = d.resumeSoon(why); resumed.push(why); return ok },
    log: () => { }
  })
  try {
    const turn = life.begin('assistant')
    await d.runSession()
    assert.equal(activity.current(ws).pauseWhy, 'user-talking')
    life.end(turn, 'failed')
    assert.equal(life.busy(), false, '失败也要释放忙碌')
    assert.equal(resumed.length, 0, 'failed 不触发续接')
  } finally { w.detach() }
})

test('A2-7 取消（用户点停止）也释放，并允许续接', async () => {
  const { life } = freshLife()
  const ws = tmpWs()
  const d = makeRunner(ws)
  const resumed = []
  const w = chatWiring.create({
    life, attentionPulse: () => { }, attentionReset: () => { },
    resumeSoon: (why) => { resumed.push(why); return d.resumeSoon(why) },
    log: () => { }
  })
  try {
    const turn = life.begin('companion')
    await d.runSession()
    assert.equal(activity.current(ws).status, 'paused')
    life.end(turn, 'cancelled')
    assert.equal(life.busy(), false)
    assert.deepEqual(resumed, ['chat-cancelled'])
    assert.equal(d.status().nextAt <= T + 1000, true, '下一场提前到现在')
  } finally { w.detach() }
})

/* ---------------- 三个真实入口都接上了 ---------------- */

const APP = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8')

test('A2-8 入口接线：assistant / companion / QQ 都进同一条生命周期', () => {
  const as = read('src/main/assistant/index.js')
  assert.ok(/chatLife\.begin\('assistant'(?:, \{ brief: [^}]+ \})?\)/.test(as), '主聊天窗 + 手机（remote.send → assistant.send）；0.87.0 起带 brief')
  assert.ok(/chatLife\.end\(chatTurn, chatResult\)/.test(as), '结束走同一处')
  assert.ok(/chatResult = \(err && err\.name === 'AbortError'\) \? 'cancelled' : 'failed'/.test(as), '异常要区分取消与失败')

  const cp = read('src/main/companion/index.js')
  assert.ok(cp.includes("chatLife.begin('companion')"), '桌宠气泡链')
  assert.ok(cp.includes("require('./chatWiring').create("), '让位/续接只有一处接线')
  assert.ok(!/try \{ if \(stageInst\) stageInst\.resumeSoon\('chat-done'\) \} catch \{ \}/.test(cp),
    '旧的 finally 续接已移除（否则两个入口各续接一次）')

  const im = read('src/main/im/brain.js')
  assert.ok(/chatLife\.begin\('qq'(?:, \{ brief: [^}]+ \})?\)/.test(im), 'QQ 也是真实聊天入口；0.87.0 起带 brief')
  assert.ok(/finally \{\s*\n\s*try \{ chatLife\.end\(chatTurn, chatRes\) \}/.test(im), 'QQ 阻塞结束也必须释放')
})

test('A2-9 语音分诊不遗留忙碌：begin 在分诊之后', () => {
  const src = read('src/main/assistant/index.js')
  const iTriage = src.indexOf("if (isVoice) {\n    try {\n      const tri = require('../companion/triage')")
  const iBegin = src.search(/chatLife\.begin\('assistant'/) 
  assert.ok(iTriage > 0 && iBegin > 0)
  assert.ok(iTriage < iBegin, 'listen/ack/asleep 在 begin 之前就 return 了，不会留下忙碌')
  assert.ok(/return \{ ok: true, silent: true \}/.test(src), '分诊不通过时直接安静返回')
})

test('A2-10 旧的忙碌判定统一到 chatBusy（不会再有一处只认 genAbort）', () => {
  const src = read('src/main/companion/index.js')
  const leftover = src.split('\n').filter((l) => l.includes('!!genAbort') && !l.includes('function chatBusy'))
  assert.equal(leftover.length, 0, '布尔判定全部收口（只剩 chatBusy 内部那一处）')
  assert.ok(/function chatBusy \(\) \{ try \{ return chatLife\.busy\(\) \|\| !!genAbort \}/.test(src))
  assert.ok(/userBusy: \(\) => \{ try \{ return chatBusy\(\) \|\| getRoleAway\(\)\.active\(\) \} catch \{ return chatBusy\(\) \} \}/.test(src), '活动让位读同一份忙碌（0.90.0 起并入角色暂离让位）')
  assert.ok(src.includes("spark.registerGate('busy', () => chatBusy())"), '统一闸读同一份忙碌')
})
