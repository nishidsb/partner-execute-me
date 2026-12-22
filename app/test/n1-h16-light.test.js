'use strict'
/**
 * H1.6-light regression.
 * 连续两场没写成（attemptFeedback mode=light）→ 不再只是无场景地干等：
 * 下一场实际去做一场不调用模型的轻歇（daze），暂停稿经既有 deferredWrite 指针原样保留，
 * 到 retryAt 后主流程照常 resume 同一 activityId。第一场失败仍 wait、三场以上仍 shelve 等待；
 * 夜里/全屏/负荷检查点仍先行；此包不新增模型/字段/文件/定时器。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const activity = require('../src/main/companion/activity')
const feedback = require('../src/main/companion/attemptFeedback')
const activityPick = require('../src/main/companion/activityPick')

const T = Date.parse('2026-12-19T14:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-light-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function beginWrite (ws, now = T) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal: { type: 'work-unit' } })
  activity.step(p.activityId, { dir: ws, now: now + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  return p.activityId
}
function failWrite (ws, id, why, at) {
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  const r = activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在' })
  assert.ok(r && r.status === 'paused')
  return r
}
function pickBase (extra = {}) {
  return { now: T, isNight: false, gaming: false, writeAvailable: true, current: null, history: [], lastKinds: [], tastes: [], rand: () => 0.5, ...extra }
}
function twoFailures (t) {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const f1 = T + 3600e3
  failWrite(ws, id, 'gen-failed', f1)
  const f2 = f1 + feedback.RETRY_WAIT_MS + 1000
  failWrite(ws, id, 'empty-output', f2)
  return { ws, id, f2 }
}

test('H1.6-light 选择: 连续两次失败 → 下一场选轻歇 daze（why=write-backoff-light），不是 wait 也不是原样重写', (t) => {
  const { ws, id, f2 } = twoFailures(t)
  const cur = activity.current(ws)
  const att = feedback.build({ wsDir: ws, now: f2 + 60e3 })
  assert.equal(att.hold, true)
  assert.equal(att.mode, 'light')
  const plan = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: att }))
  assert.equal(plan.kind, 'daze')
  assert.equal(plan.tier, 1)
  assert.equal(plan.why, 'write-backoff-light')
  assert.ok(!plan.wait, '轻歇是一场真实场景，不是空等计划')
  assert.match(plan.label, /两场没写成|歇口气/)
  // 第一场失败仍是 wait，不抢跑；三场及以上仍是 shelve wait（先放一放），只有第二次失败走轻歇
  const { ws: w2, id: i2 } = workspaceAndOneFail(t, 'gen-failed')
  const first = feedback.build({ wsDir: w2, now: T + 3600e3 + 60e3 })
  assert.equal(first.mode, 'wait')
  const wait = activityPick.pick(pickBase({ current: activity.current(w2), attempt: first }))
  assert.equal(wait.wait, true)
  assert.equal(wait.why, 'write-retry-wait')
  // 在 light 的 2 小时内都建议轻歇；到点后不再 hold，原 resume 接回同一份稿子
  assert.equal(feedback.build({ wsDir: ws, now: att.retryAt - 1 }).mode, 'light')
  const later = feedback.build({ wsDir: ws, now: att.retryAt })
  assert.equal(later.hold, false)
  const resumed = activityPick.pick(pickBase({ now: att.retryAt, current: cur, attempt: later }))
  assert.equal(resumed.kind, 'write')
  assert.equal(resumed.why, 'resume')
  assert.equal(resumed.resumeFrom.activityId, id)
})
function workspaceAndOneFail (t, why) {
  const ws = workspace(t)
  const id = beginWrite(ws)
  failWrite(ws, id, why, T + 3600e3)
  return { ws, id }
}

test('H1.6-light 硬约束与顺序: 夜里/全屏/负荷检查点仍先于轻歇；afterglow settle 不能把轻歇变成空等', (t) => {
  const { ws, f2 } = twoFailures(t)
  const cur = activity.current(ws)
  const att = feedback.build({ wsDir: ws, now: f2 + 60e3 })
  assert.equal(activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: att, isNight: true })).why, 'night')
  assert.equal(activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: att, gaming: true })).why, 'gaming')
  const gate = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: att, vitalityGate: { mode: 'light', kind: 'daze', why: 'overloaded', label: '过载' } }))
  assert.equal(gate.why, 'overloaded')
  // attempt 排在 afterglow 前：轻歇依据仍如实记为 write-backoff-light
  const both = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: att, afterglow: { mode: 'settle', why: 'annoyed', label: '烦' } }))
  assert.equal(both.kind, 'daze')
  assert.equal(both.why, 'write-backoff-light')
  // 旧调用不传 attempt 保持原行为
  const legacy = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, rand: () => 0.99 }))
  assert.equal(legacy.kind, 'write')
  assert.equal(legacy.why, 'resume')
})

test('H1.6-light stageRunner 真路径: 第二败后 runSession 真的做一场无模型轻歇，稿子走既有 deferredWrite 指针保留，到点可 resume 同一稿', async (t) => {
  const stageRunner = require('../src/main/companion/stageRunner')
  const { ws, id, f2 } = twoFailures(t)
  let clock = f2 + 60e3
  const calls = { model: 0, fetch: 0, scene: 0, done: 0 }
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    now: () => clock, monotonicNow: () => clock, rand: () => 0.5,
    roleId: () => ROLE, wsDir: () => ws, spaceDir: () => path.join(ws, 'her-space'),
    tastes: () => [], goals: () => null,
    stage: { start() { }, done() { calls.done++ }, scene() { calls.scene++ }, thinking() { }, line() { }, appendText() { }, fileView() { } },
    llm: { chatStreamWriting: async () => { calls.model++; return { content: 'x' } }, chatOnce: async () => { calls.model++; return { content: '' } }, chatStreamAuto: async () => { calls.model++; return { content: '' } } },
    llmCfg: () => null,
    say: async () => null,
    sleep: async () => { clock += 1000 },
    userBusy: () => false,
    workGate: () => ({ ok: true }),
    fetchImpl: async () => { calls.fetch++; throw Error('network-forbidden') },
    spark: { claim: () => ({ ok: true }), release() { }, readGates: () => ({}) }
  })
  const pre = activity.current(ws)
  await runner.runSession()
  const st = runner.status()
  assert.equal(st.lastPlan && st.lastPlan.why, 'write-backoff-light')
  assert.equal(st.lastPlan.kind, 'daze')
  assert.equal(calls.scene > 0, true, '真的展示了一场轻歇，不是空计划')
  assert.equal(calls.model, 0, '轻歇不调用模型')
  assert.equal(calls.fetch, 0, '轻歇不访问网络')
  assert.ok(st.today >= 1, '轻歇作为一场真实场景收尾')
  const cur = activity.current(ws)
  assert.equal(cur.kind, 'daze')
  assert.equal(cur.deferredWriteId, id, '暂停稿由既有 deferredWrite 指针原样挂住')
  const deferred = activity.deferredWrite(ws, ROLE, false, Date.now())
  assert.ok(deferred && deferred.activityId === id, '原稿仍能经原 owner 找回')
  assert.equal(deferred.status, 'paused')
  assert.equal(deferred.pauseWhy, 'empty-output')
  assert.equal(deferred.progress.text, pre.progress.text, '进度原文未被轻歇改动')
  // 2 小时窗内：真正完成一次轻歇后转入到点前的等待，不会原样重试或反复轻歇
  const still = feedback.build({ wsDir: ws, now: clock + 1000, current: deferred })
  assert.equal(still.mode, 'wait')
  assert.equal(still.why, 'write-backoff-wait')
  assert.equal(still.hold, true)
  assert.equal(still.retryAt, f2 + feedback.LIGHT_BACKOFF_MS)
  // 到点：反馈不再 hold，既有 resumeCandidate 仍接回同一份稿子
  const retryAt = still.retryAt
  const due = feedback.build({ wsDir: ws, now: retryAt, current: deferred })
  assert.equal(due.hold, false)
  assert.ok(activityPick.resumeCandidate(deferred, retryAt))
  const next = activityPick.pick(pickBase({ now: retryAt, current: deferred, attempt: due, rand: () => 0.99 }))
  assert.equal(next.why, 'resume')
  assert.equal(next.kind, 'write')
  assert.equal(next.resumeFrom.activityId, id)
  // 没有新增状态字段/文件：轻歇只复用既有活动 ledger/current 与 deferredWrite 指针
  assert.ok(!('failStreak' in cur) && !('attempts' in cur))
})

test('H1.6-light 接线: activityPick 对 light 返回 daze；仍无模型/网络/定时器/新字段', () => {
  const pickSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activityPick.js'), 'utf8')
  assert.match(pickSrc, /if \(att && att\.hold\) \{\s*if \(att\.mode === 'light'\) \{[\s\S]{0,260}kind: 'daze'/)
  const fbSrc = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.ok(!/chatStream|chatOnce|fetch\(|synthesize|setInterval|setTimeout|writeFileSync|appendFileSync/.test(fbSrc))
})
