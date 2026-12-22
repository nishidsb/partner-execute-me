'use strict'
/**
 * H1.6 attemptFeedback regression.
 * 写作（小屏手记/项目写作）真实失败后，下一步不再按平常节奏原样重发同一请求：
 * 连续 1/2/≥3 次失败 → 30 分钟 / 2 小时 / 24 小时等待（只读既有 activity 账本与投影）；
 * 中断、重启对账、完成、真实进展都会打断失败链；账本缺失/损坏/时钟回拨按无证据保守处理；
 * 到点后照常恢复原选择（仍可 resume 同一份稿子），不永久锁死。全部用合成临时工作区。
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

const T = Date.parse('2026-12-19T10:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-retry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function dirOf (ws) { return activity.dirOf(ws) }
function ledgerPath (ws) { return path.join(dirOf(ws), 'ledger.jsonl') }
function currentPath (ws) { return path.join(dirOf(ws), 'current.json') }
function beginWrite (ws, now = T) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal: { type: 'work-unit' } })
  assert.ok(p && p.activityId, 'fixture begins a real write activity')
  const stepped = activity.step(p.activityId, { dir: ws, now: now + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  assert.ok(stepped, 'fixture records real progress')
  return p.activityId
}
function failWrite (ws, id, why, at) {
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  const r = activity.finish(id, { dir: ws, status: 'paused', why, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在', now: at })
  assert.ok(r && r.status === 'paused' && r.pauseWhy === why, 'fixture failure lands in the existing projection')
  return r
}
function pickBase (extra = {}) {
  return {
    now: T, isNight: false, gaming: false, writeAvailable: true,
    current: null, history: [], lastKinds: [], tastes: [], rand: () => 0.5, ...extra
  }
}

test('H1.6 attemptFeedback: 没有暂停写作/没有失败记录时完全不介入，且不写盘', (t) => {
  const ws = workspace(t)
  assert.equal(feedback.build({ wsDir: '' }).hold, false)
  assert.equal(feedback.build({ wsDir: ws, now: T }).hold, false)
  const id = beginWrite(ws)
  assert.equal(feedback.build({ wsDir: ws, now: T + 5000 }).hold, false, '进行中未收尾不算失败')
  const before = { cur: fs.readFileSync(currentPath(ws), 'utf8'), led: fs.readFileSync(ledgerPath(ws), 'utf8') }
  const out = feedback.build({ wsDir: ws, now: T + 6000 })
  assert.equal(out.hold, false)
  assert.equal(out.streak, 0)
  assert.equal(fs.readFileSync(currentPath(ws), 'utf8'), before.cur)
  assert.equal(fs.readFileSync(ledgerPath(ws), 'utf8'), before.led)
  // 普通真实进展收尾（非失败）同样不触发
  activity.finish(id, { dir: ws, status: 'paused', why: 'user-talking', now: T + 7000 })
  assert.equal(feedback.build({ wsDir: ws, now: T + 8000 }).hold, false)
})

test('H1.6 第一次没写成: 先等 30 分钟再原样试，不是冷却一到就重发；到点自动恢复资格', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  failWrite(ws, id, 'gen-failed', failAt)
  const ledgerBefore = fs.readFileSync(ledgerPath(ws), 'utf8')
  const curBefore = fs.readFileSync(currentPath(ws), 'utf8')
  const early = feedback.build({ wsDir: ws, now: failAt + 60e3 })
  assert.equal(early.hold, true)
  assert.equal(early.streak, 1)
  assert.equal(early.mode, 'wait')
  assert.equal(early.why, 'write-retry-wait')
  assert.equal(early.activityId, id)
  assert.equal(early.retryAt, failAt + feedback.RETRY_WAIT_MS)
  assert.match(early.label, /没写成|再试/)
  assert.equal(feedback.build({ wsDir: ws, now: early.retryAt - 1 }).hold, true)
  assert.equal(feedback.build({ wsDir: ws, now: early.retryAt }).hold, false, '到点后允许正常再试一次')
  assert.equal(fs.readFileSync(ledgerPath(ws), 'utf8'), ledgerBefore, '投影不改账本')
  assert.equal(fs.readFileSync(currentPath(ws), 'utf8'), curBefore, '投影不改原稿检查点')
  const cur = activity.current(ws)
  assert.equal(cur.status, 'paused')
  assert.equal(cur.pauseWhy, 'gen-failed')
  assert.match(cur.progress.text, /写到第二段/, '已有进度原样保留')
})

test('H1.6 连着两次没写成: 放缓到 2 小时；到点仍给一次试笔，成功/进展即清零整条链', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const f1 = T + 3600e3
  failWrite(ws, id, 'empty-output', f1)
  const f2 = f1 + feedback.RETRY_WAIT_MS + 1000
  failWrite(ws, id, 'save-failed', f2)
  const out = feedback.build({ wsDir: ws, now: f2 + 60e3 })
  assert.equal(out.hold, true)
  assert.equal(out.streak, 2)
  assert.equal(out.mode, 'light')
  assert.equal(out.why, 'write-backoff-light')
  assert.equal(out.retryAt, f2 + feedback.LIGHT_BACKOFF_MS)
  assert.match(out.label, /两场没写成|歇口气/)
  assert.equal(feedback.build({ wsDir: ws, now: out.retryAt - 1 }).hold, true)
  assert.equal(feedback.build({ wsDir: ws, now: out.retryAt }).hold, false)
  assert.equal(activity.current(ws).activityId, id, '等待期间不换稿子、不丢检查点')
  // 到点后的试笔产生了真实进展（stageRunner 对未收尾的监督写作记为 paused/interrupted）→ 链清零
  activity.resume(id, { dir: ws, now: out.retryAt + 10 })
  activity.finish(id, { dir: ws, status: 'paused', why: 'interrupted', now: out.retryAt + 5000, text: '在《小屏幕手记.md》里写了新的一段' })
  const after = feedback.build({ wsDir: ws, now: out.retryAt + 6000 })
  assert.equal(after.hold, false)
  assert.equal(after.streak, 0)
})

test('H1.6 连续三次及以上: 先放 24 小时；之后仍有一次试笔机会（不永久锁死），再失败继续按 24 小时缓', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  let at = T + 3600e3
  let expectedStreak = 0
  for (const [why, span] of [['gen-failed', feedback.RETRY_WAIT_MS], ['empty-output', feedback.LIGHT_BACKOFF_MS], ['gen-failed', feedback.SHELVE_MS], ['duplicate-output', feedback.SHELVE_MS]]) {
    failWrite(ws, id, why, at)
    expectedStreak++
    const out = feedback.build({ wsDir: ws, now: at + 1000 })
    assert.equal(out.hold, true)
    assert.equal(out.streak, expectedStreak)
    assert.equal(out.retryAt, at + span)
    if (expectedStreak >= 3) {
      assert.equal(out.mode, 'shelve')
      assert.equal(out.why, 'write-shelved')
      assert.match(out.label, /放一放|没写成/)
    }
    assert.equal(feedback.build({ wsDir: ws, now: at + span }).hold, false, '到点仍给一次试笔，不永久锁死')
    at = at + span + 1000
  }
  // 第四次失败后回到原 reconciler 的 paused 状态不变
  assert.equal(activity.current(ws).status, 'paused')
})

test('H1.6 反例边界: 中断/游戏/角色切换/重启对账及非明确失败的收尾都不算失败，不触发等待', (t) => {
  for (const why of ['user-talking', 'user-interrupt', 'human-return', 'game', 'role-switch', 'activity-changed', 'app-restart', 'role-switch', 'artifact-conflict', '']) {
    const ws = workspace(t)
    const id = beginWrite(ws)
    activity.finish(id, { dir: ws, status: 'paused', why, now: T + 7200e3 })
    const out = feedback.build({ wsDir: ws, now: T + 7300e3 })
    assert.equal(out.hold, false, '单次非失败收尾不应触发：' + JSON.stringify(why))
    assert.equal(out.streak, 0)
  }
  // 失败之后被用户打断：链断开，不把这次打断记成又一次失败
  const ws = workspace(t)
  const id = beginWrite(ws)
  failWrite(ws, id, 'gen-failed', T + 3600e3)
  assert.equal(feedback.build({ wsDir: ws, now: T + 3700e3 }).hold, true)
  activity.finish(id, { dir: ws, status: 'paused', why: 'user-talking', now: T + 3800e3 })
  assert.equal(feedback.build({ wsDir: ws, now: T + 3900e3 }).hold, false)
  // 完成/放下也清零
  for (const [status, why] of [['done', ''], ['abandoned', 'given-up']]) {
    const w2 = workspace(t)
    const i2 = beginWrite(w2)
    failWrite(w2, i2, 'empty-output', T + 3600e3)
    activity.finish(i2, { dir: w2, status, why, now: T + 3700e3 })
    assert.equal(feedback.build({ wsDir: w2, now: T + 3800e3 }).hold, false, status + ' clears the chain')
  }
})

test('H1.6 只读与保守: 账本缺失/损坏、时钟回拨都不产生等待；轮转归档仍可找回同一失败链', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  failWrite(ws, id, 'gen-failed', failAt)
  assert.equal(feedback.build({ wsDir: ws, now: failAt + 1000 }).hold, true)
  // 时钟回拨：不制造超长锁定
  const rollback = feedback.build({ wsDir: ws, now: failAt - 60000 })
  assert.equal(rollback.hold, false)
  // 轮转：把当前账本归档成旧文件，仍能读出同一 activityId 的失败链；投影文件保持原样
  const curRaw = fs.readFileSync(currentPath(ws), 'utf8')
  fs.renameSync(ledgerPath(ws), path.join(dirOf(ws), 'ledger.old-2026-12-19.jsonl'))
  const rotated = feedback.build({ wsDir: ws, now: failAt + 2000 })
  assert.equal(rotated.hold, true)
  assert.equal(rotated.activityId, id)
  assert.equal(fs.readFileSync(currentPath(ws), 'utf8'), curRaw)
  assert.equal(fs.existsSync(ledgerPath(ws)), false, '读取归档不生成新账本')
  // 损坏行 → 保守无证据
  fs.writeFileSync(ledgerPath(ws), '{broken-json\n', 'utf8')
  assert.equal(feedback.build({ wsDir: ws, now: failAt + 3000 }).hold, false)
  fs.rmSync(ledgerPath(ws))
  fs.rmSync(path.join(dirOf(ws), 'ledger.old-2026-12-19.jsonl'))
  assert.equal(feedback.build({ wsDir: ws, now: failAt + 4000 }).hold, false, '账本没了就不猜')
  assert.equal(feedback.streakOf({ wsDir: ws }).streak, 0)
  // current 损坏/缺失也不猜
  fs.writeFileSync(currentPath(ws), '{bad', 'utf8')
  assert.equal(feedback.build({ wsDir: ws, now: failAt + 5000 }).hold, false)
})

test('H1.6 下一场选择消费记录: hold 时返回既有 wait 计划；硬约束仍先行；到点/无记录时照常 resume', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  failWrite(ws, id, 'save-failed', failAt)
  const cur = activity.current(ws)
  const att = feedback.build({ wsDir: ws, now: failAt + 60e3 })
  const plan = activityPick.pick(pickBase({ now: failAt + 60e3, current: cur, attempt: att, rand: () => 0.01 }))
  assert.equal(plan.wait, true)
  assert.equal(plan.kind, 'write')
  assert.equal(plan.why, 'write-retry-wait')
  assert.equal(plan.retryAt, att.retryAt)
  assert.equal(plan.tier, 0)
  assert.match(plan.label, /没写成|再试/)
  // 余温想先短歇也不能越过失败等待（避免一场 daze 后立刻又拿同一份稿子重撞）
  const both = activityPick.pick(pickBase({ now: failAt + 60e3, current: cur, attempt: att, afterglow: { mode: 'settle', why: 'annoyed', label: '烦' } }))
  assert.equal(both.wait, true)
  assert.equal(both.why, 'write-retry-wait')
  // 原硬约束仍排在等待之前
  assert.equal(activityPick.pick(pickBase({ now: failAt + 60e3, current: cur, attempt: att, isNight: true })).why, 'night')
  assert.equal(activityPick.pick(pickBase({ now: failAt + 60e3, current: cur, attempt: att, gaming: true })).why, 'gaming')
  const gate = activityPick.pick(pickBase({ now: failAt + 60e3, current: cur, attempt: att, vitalityGate: { mode: 'light', kind: 'daze', why: 'overloaded', label: '过载' } }))
  assert.equal(gate.why, 'overloaded')
  // 到点后 feedback 不再 hold → 原 resume 逻辑接回同一份稿子
  const later = feedback.build({ wsDir: ws, now: att.retryAt })
  assert.equal(later.hold, false)
  const resumed = activityPick.pick(pickBase({ now: att.retryAt, current: cur, attempt: later }))
  assert.equal(resumed.why, 'resume')
  assert.equal(resumed.kind, 'write')
  assert.equal(resumed.resumeFrom.activityId, id)
  // 旧调用（不传 attempt）保持原行为
  const legacy = activityPick.pick(pickBase({ now: att.retryAt, current: cur }))
  assert.equal(legacy.why, 'resume')
})

test('H1.6 接线: stageRunner 在选场前读只读尝试反馈并传入 pick；wait 计划沿用既有等待分支、不被写作不可用改写', () => {
  const runner = fs.readFileSync(path.join(APP, 'src/main/companion/stageRunner.js'), 'utf8')
  assert.match(runner, /const attemptFeedback = require\('\.\/attemptFeedback'\)/)
  const pickPlan = runner.slice(runner.indexOf('function pickPlan'), runner.indexOf('function pickScene'))
  assert.match(pickPlan, /attemptFeedback\.build\(\{ wsDir: ws0, now: now\(\), current: attCur \|\| undefined \}\)/)
  assert.match(pickPlan, /actRaw\.deferredWrite\?\.\(ws0, rid, false, now\(\)\)/)
  assert.match(pickPlan, /afterglow: trace,\s*attempt,\s*rand/)
  assert.match(runner, /if \(plan\.kind === 'write' && !plan\.wait && !writeAvailable && deps\.writer\)/)
  assert.match(runner, /if \(plan\.wait\) \{[\s\S]{0,260}plan\.retryAt/)
  const mod = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.ok(!/chatStream|chatOnce|fetch\(|synthesize|setInterval|setTimeout|writeFileSync|appendFileSync/.test(mod), 'attemptFeedback 只读、无模型/网络/定时器/写入')
  const pickSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activityPick.js'), 'utf8')
  assert.match(pickSrc, /if \(att && att\.hold\)/)
  assert.match(pickSrc, /String\(att\.why \|\| 'write-retry-wait'\)/)
})

test('H1.6 stageRunner 真路径: 失败后的下一场直接排入等待，不启动场景、不调用模型或网络', async (t) => {
  const stageRunner = require('../src/main/companion/stageRunner')
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  failWrite(ws, id, 'gen-failed', failAt)
  let clock = failAt + 60e3
  const calls = { model: 0, fetch: 0, scene: 0 }
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    now: () => clock, monotonicNow: () => clock, rand: () => 0.5,
    roleId: () => ROLE, wsDir: () => ws, spaceDir: () => path.join(ws, 'her-space'),
    tastes: () => [], goals: () => null,
    stage: { start() { }, done() { }, scene() { calls.scene++ }, thinking() { }, line() { }, appendText() { }, fileView() { } },
    llm: { chatStreamWriting: async () => { calls.model++; return { content: 'x' } }, chatOnce: async () => { calls.model++; return { content: '' } }, chatStreamAuto: async () => { calls.model++; return { content: '' } } },
    llmCfg: () => null,
    say: async () => null,
    sleep: async () => { },
    userBusy: () => false,
    workGate: () => ({ ok: true }),
    fetchImpl: async () => { calls.fetch++; throw Error('network-forbidden') },
    spark: { claim: () => ({ ok: true }), release() { }, readGates: () => ({}) }
  })
  await runner.runSession()
  const st = runner.status()
  assert.equal(st.lastPlan && st.lastPlan.why, 'write-retry-wait')
  assert.equal(st.lastPlan.kind, 'write')
  assert.equal(st.today, 0, '等待不是一场做完的活动')
  assert.equal(calls.scene, 0, '等待期间不展示/启动任何场景')
  assert.equal(calls.model, 0, '等待期间不调用模型')
  assert.equal(calls.fetch, 0, '等待期间不访问网络')
  assert.equal(st.nextAt, Math.max(clock + 60000, Math.min(clock + 20 * 60000, failAt + feedback.RETRY_WAIT_MS)), '复用既有等待分支按 retryAt 排下一次检查')
  assert.equal(activity.current(ws).activityId, id, '同一份稿子原样暂停在检查点')
})
