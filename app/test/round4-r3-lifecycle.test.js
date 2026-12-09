'use strict'
/**
 * 0.88.0（第三轮返工 R3）完整的并发聊天生命周期
 *
 * 旧实现只记「最新一轮」：A 还在生成、B 开始后先结束，busy() 直接变 false，
 * 被对话打断的活动提前放回日程。这里按任务书的顺序表逐条打，并接到
 * **真 stageRunner + 真 activity** 上验证「恢复次数与时机」。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const chatLifecycle = require('../src/main/companion/chatLifecycle')
const chatWiring = require('../src/main/companion/chatWiring')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

const T = 1_700_000_000_000

function freshLife () {
  chatLifecycle.rebind({ now: () => T, log: () => { } })
  /* 用模块本身（有 on/begin/end/busy/reset），和宿主接线时同一份 */
  return { life: chatLifecycle, mod: chatLifecycle }
}

function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r3-')) }
function stubStage () {
  return { start () { }, done () { }, thinking () { }, scene () { }, fileView () { }, appendText () { }, line () { } }
}

/* ---------------- 任务书顺序表：八种结束顺序 ---------------- */

test('R3-1 A 开始 → B 开始 → A 结束：B 有效时保持忙碌', () => {
  const { life } = freshLife()
  const a = life.begin('companion')
  const b = life.begin('assistant')
  const ra = life.end(a, 'done')
  assert.equal(ra.pending, 1)
  assert.equal(ra.resume, false)
  assert.equal(life.busy(), true)
  assert.equal(life.current().id, b, '在途的还是 B')
})

test('R3-2 A 开始 → B 开始 → B 结束（新轮先结束，旧轮还在跑）：不提前解除', () => {
  const { life } = freshLife()
  const a = life.begin('companion')
  const b = life.begin('assistant')
  const rb = life.end(b, 'done')
  assert.equal(rb.ok, true)
  assert.equal(rb.pending, 1, 'A 还在途')
  assert.equal(rb.resume, false, '绝不能在这里续接')
  assert.equal(life.busy(), true, '这正是旧实现出错的那一步')
  assert.equal(life.current().id, a)
  const ra = life.end(a, 'done')
  assert.equal(ra.resume, true, '最后一条结束才恢复')
  assert.equal(life.busy(), false)
})

test('R3-3 三轮交错结束：只有最后一轮结束后恢复一次', () => {
  const { life } = freshLife()
  const ends = []
  const off = chatLifecycle.on('end', (ev) => ends.push(ev))
  try {
    const a = life.begin('companion')
    const b = life.begin('assistant')
    const c = life.begin('qq')
    assert.equal(life.end(b, 'done').resume, false)
    assert.equal(life.end(a, 'done').resume, false)
    const rc = life.end(c, 'done')
    assert.equal(rc.resume, true)
    assert.equal(ends.filter((e) => e.resume).length, 1, '整个过程中只恢复一次')
    assert.deepEqual(ends.map((e) => e.pending), [2, 1, 0])
  } finally { off() }
})

test('R3-4 一轮失败、其余继续：不提前解除其余占用', () => {
  const { life } = freshLife()
  const a = life.begin('assistant')
  const b = life.begin('qq')
  const ra = life.end(a, 'failed')
  assert.equal(ra.resume, false)
  assert.equal(life.busy(), true, 'B 还在，活动不能回来')
  const rb = life.end(b, 'done')
  assert.equal(rb.resume, true)
})

test('R3-5 一轮取消、其余继续：取消不污染后续输出与续接', () => {
  const { life } = freshLife()
  const a = life.begin('assistant')
  const b = life.begin('remote')
  const ra = life.end(a, 'cancelled')
  assert.equal(ra.resume, false, '还有一轮在途')
  assert.equal(life.busy(), true)
  const rb = life.end(b, 'cancelled')
  assert.equal(rb.resume, true, '最后一轮取消也算结束，可以回来')
})

test('R3-6 长对话中插入短回应：长轮状态保持正确', () => {
  const { life } = freshLife()
  const a = life.begin('companion')
  const brief = life.begin('assistant', { brief: true })
  assert.equal(brief, 0, '短回应不占轮次号')
  assert.equal(life.busy(), true, '短回应不改变忙碌（长轮本来就在忙）')
  assert.equal(life.current().id, a, '长轮仍然是当前轮')
  const rb = life.end(brief, 'done')
  assert.equal(rb.resume, false, '短回应结束不许续接')
  assert.equal(life.busy(), true)
  const ra = life.end(a, 'done')
  assert.equal(ra.resume, true)
})

test('R3-7 重复 end、迟到 end：幂等，无重复恢复', () => {
  const { life } = freshLife()
  let resumes = 0
  const off = chatLifecycle.on('end', (ev) => { if (ev.resume) resumes++ })
  try {
    const a = life.begin('assistant')
    assert.equal(life.end(a, 'done').resume, true)
    const again = life.end(a, 'done')
    assert.equal(again.ok, true)
    assert.equal(again.duplicate, true, '重复回调判为幂等')
    assert.equal(again.resume, false)
    assert.equal(resumes, 1, '只恢复了一次')
    assert.equal(life.busy(), false)
  } finally { off() }
})

test('R3-8 切换角色后旧结果返回：不更新新状态', () => {
  const { life } = freshLife()
  let resumes = 0
  const off = chatLifecycle.on('end', (ev) => { if (ev.resume) resumes++ })
  try {
    const a = life.begin('assistant')
    life.reset('role-switch')
    assert.equal(life.busy(), false, '切角色后旧轮次被丢弃')
    const late = life.end(a, 'done')
    assert.equal(late.ok, false, '迟到的旧结果认不出这轮')
    assert.equal(late.error, 'no-turn')
    assert.equal(resumes, 0, '不给新角色触发续接')
  } finally { off() }
})

/* ---------------- 真 stageRunner + 真 activity：恢复的时机与次数 ---------------- */

function makeRunner (ws, life) {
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
    userBusy: () => life.busy(),        // 和宿主同一份判定
    activity,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
}

test('R3-9 真链路：新轮先结束时活动不让回来，最后一轮结束才恢复一次', async () => {
  const { life } = freshLife()
  const ws = tmpWs()
  const d = makeRunner(ws, life)
  const resumed = []
  const w = chatWiring.create({
    life,
    attentionPulse: () => { },
    attentionReset: () => { },
    resumeSoon: (why) => { const ok = d.resumeSoon(why); resumed.push({ why, ok }); return ok },
    log: () => { }
  })
  try {
    /* 第 1 场：没人说话，活动正常收尾 */
    await d.runSession()
    assert.equal(activity.current(ws).status, 'done')

    /* 第 2 场：A（桌宠气泡）正在生成时，B（桌面聊天窗）也进来，且 B 先结束 */
    const a = life.begin('companion')
    await d.runSession()
    assert.equal(activity.current(ws).status, 'paused', '对话中，活动让位')
    const b = life.begin('assistant')
    life.end(b, 'done')
    assert.equal(life.busy(), true, 'A 还在生成')
    assert.equal(resumed.length, 0, 'B 结束时不许恢复活动')

    /* A 结束：这才放回来，且只放一次 */
    life.end(a, 'done')
    assert.equal(life.busy(), false)
    assert.equal(resumed.length, 1, '整段只恢复一次')
    assert.equal(resumed[0].why, 'chat-done')

    /* 重复 end 不再触发 */
    life.end(a, 'done')
    assert.equal(resumed.length, 1)
  } finally { w.detach() }
})

test('R3-10 真链路：短回应不打断正在进行的长对话', async () => {
  const { life } = freshLife()
  const ws = tmpWs()
  const d = makeRunner(ws, life)
  const resumed = []
  const w = chatWiring.create({
    life,
    attentionPulse: () => { },
    attentionReset: () => { },
    resumeSoon: (why) => { const ok = d.resumeSoon(why); resumed.push({ why, ok }); return ok },
    log: () => { }
  })
  try {
    const a = life.begin('assistant')
    const brief = life.begin('companion', { brief: true })
    life.end(brief, 'done')
    assert.equal(life.busy(), true, '长轮还在')
    assert.equal(resumed.length, 0)
    life.end(a, 'done')
    assert.equal(resumed.length, 1)
  } finally { w.detach() }
})
