'use strict'
/**
 * H1.6-giveup regression.
 * 同一份普通手记连续第 5 次真实失败 → attemptFeedback 给出 abandon:true；stageRunner 经既有
 * activity.finish 明确记为 abandoned/repeated-failures（保留已写下的进度、不冒充完成），
 * 这一场按 pick 既有放下分支轻歇一场（无模型/网络）再去做别的；项目稿不自动放弃（仍 shelve 等待）；
 * 前 4 次保持原等待/轻歇/暂放节奏；放弃后反馈归零，新写另一份稿不受旧失败链影响。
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

const T = Date.parse('2026-12-19T19:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-giveup-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function beginWrite (ws, now = T, goal = { type: 'work-unit' }) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal })
  activity.step(p.activityId, { dir: ws, now: now + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  return p.activityId
}
function failWrite (ws, id, why, at) {
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  const r = activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在' })
  assert.ok(r && r.status === 'paused' && r.pauseWhy === why, 'failure lands as paused in existing owner')
  return r
}
function fiveFailures (t, goal) {
  const ws = workspace(t)
  const id = beginWrite(ws, T, goal)
  let at = T + 3600e3
  const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
  const times = []
  for (let i = 0; i < 5; i++) {
    failWrite(ws, id, i % 2 ? 'empty-output' : 'gen-failed', at)
    times.push(at)
    at += (spans[i] || feedback.SHELVE_MS) + 1000
  }
  return { ws, id, times, lastFailAt: times[4] }
}

test('H1.6-giveup: 第 4 次失败仍是 24 小时暂放；第 5 次给出「先放下」——hold=false、due=false、保留原稿', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
  let at = T + 3600e3
  let fourthAt = 0
  for (let i = 0; i < 4; i++) { fourthAt = at; failWrite(ws, id, 'gen-failed', at); at += spans[i] + 1000 }
  const fourth = feedback.build({ wsDir: ws, now: fourthAt + 1000 }) // right after 4th fail
  assert.equal(fourth.streak, 4)
  assert.equal(fourth.mode, 'shelve')
  assert.equal(fourth.hold, true)
  assert.equal(fourth.abandon, false)
  // 第 5 次真实失败
  const fifthAt = at
  failWrite(ws, id, 'save-failed', fifthAt)
  const before = feedback.build({ wsDir: ws, now: fifthAt + 1000 })
  assert.equal(before.streak, 5)
  assert.equal(before.abandon, true)
  assert.equal(before.hold, false)
  assert.equal(before.due, false)
  assert.equal(before.why, 'write-repeated-failures')
  assert.equal(before.label, feedback.ABANDON_LABEL)
  assert.match(before.label, /放下|没写成|不硬写/)
  assert.equal(before.activityId, id)
  // 只是反馈建议，尚未由 owner 落账：稿子仍 paused，进度原样
  const cur = activity.current(ws)
  assert.equal(cur.status, 'paused')
  assert.match(cur.progress.text, /写到第二段/)
  // 时钟回拨不触发放弃
  const back = feedback.build({ wsDir: ws, now: fifthAt - 1000 })
  assert.equal(back.abandon, false)
  assert.equal(back.hold, false)
})

test('H1.6-giveup: 普通手记被 owner 明确记为先放下后，反馈归零、选场按既有放下分支先轻歇，不动进度；新稿不受旧链影响', (t) => {
  const { ws, id, lastFailAt } = fiveFailures(t)
  const cur = activity.current(ws)
  const att = feedback.build({ wsDir: ws, now: lastFailAt + 1000 })
  assert.equal(att.abandon, true)
  // 由既有 activity.finish 落账（stageRunner 实际做的事）
  const left = activity.finish(id, { dir: ws, status: 'abandoned', why: 'repeated-failures', text: att.label, now: lastFailAt + 2000 })
  assert.ok(left && left.status === 'abandoned')
  assert.equal(left.abandonWhy, 'repeated-failures')
  assert.match(left.progress.text, /写到第二段/, '已写下的进度保留，不被失败说明替换')
  assert.match(left.progress.text, /放下|不硬写/, '放下理由写进既有进度文字')
  const after = feedback.build({ wsDir: ws, now: lastFailAt + 3000 })
  assert.equal(after.hold, false)
  assert.equal(after.abandon, false)
  assert.equal(after.due, false)
  assert.equal(after.streak, 0)
  const plan = activityPick.pick({ now: lastFailAt + 3000, isNight: false, gaming: false, writeAvailable: true, current: left, history: [], lastKinds: [], tastes: [], rand: () => 0.99, attempt: after })
  assert.equal(plan.kind, 'daze')
  assert.equal(plan.why, 'repeated-failures')
  assert.equal(plan.tier, 1)
  assert.match(plan.label, /放下了写字|先歇一会儿/)
  // 新写另一份稿：新 activityId 不带旧失败链
  const second = beginWrite(ws, lastFailAt + 4000)
  assert.notEqual(second, id)
  const fresh = feedback.build({ wsDir: ws, now: lastFailAt + 5000 })
  assert.equal(fresh.hold, false)
  assert.equal(fresh.abandon, false)
})

test('H1.6-giveup 边界: 项目稿即使连续 5 次失败也不自动放弃，仍按 24 小时暂放等待；stageRunner 只在普通稿上落账', (t) => {
  const { ws, id, lastFailAt } = fiveFailures(t, { type: 'project', projectId: 'p1' })
  const out = feedback.build({ wsDir: ws, now: lastFailAt + 1000 })
  assert.equal(out.streak, 5)
  assert.equal(out.abandon, false, 'project writing never auto-abandons')
  assert.equal(out.hold, true)
  assert.equal(out.mode, 'shelve')
  assert.equal(out.why, 'write-shelved')
  const cur = activity.current(ws)
  const plan = activityPick.pick({ now: lastFailAt + 1000, isNight: false, gaming: false, writeAvailable: true, current: cur, history: [], lastKinds: [], tastes: [], rand: () => 0.5, attempt: out })
  assert.equal(plan.wait, true)
  assert.equal(plan.why, 'write-shelved')
  assert.equal(activity.current(ws).status, 'paused', 'pure pick does not write; owner state unchanged')
})

test('H1.6-giveup 接线: attemptFeedback 在第 5 次给 abandon；stageRunner 经既有 finish(abandoned) 落账且项目稿跳过；activityPick 接收 repeated-failures', () => {
  const fbSrc = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.match(fbSrc, /const ABANDON_STREAK = 5/)
  assert.match(fbSrc, /if \(s\.streak >= ABANDON_STREAK && cur\.goal\?\.type !== 'project'\)/)
  assert.match(fbSrc, /abandon: true, why: 'write-repeated-failures', label: ABANDON_LABEL/)
  const runner = fs.readFileSync(path.join(APP, 'src/main/companion/stageRunner.js'), 'utf8')
  const pickPlan = runner.slice(runner.indexOf('function pickPlan'), runner.indexOf('function pickScene'))
  assert.match(pickPlan, /if \(attempt && attempt\.abandon && cur && cur\.status === 'paused' && cur\.kind === 'write' && cur\.activityId === attempt\.activityId && cur\.goal\?\.type !== 'project'\)/)
  assert.match(pickPlan, /actRaw\.finish\(cur\.activityId, \{ dir: ws0, status: 'abandoned', why: 'repeated-failures', text: attempt\.label, now: now\(\) \}\)/)
  assert.match(pickPlan, /cur = actRaw\.current\(ws0\) \|\| left/)
  assert.match(pickPlan, /attempt = attemptFeedback\.build\(\{ wsDir: ws0, now: now\(\), current: cur \}\)/)
  const pickSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activityPick.js'), 'utf8')
  assert.match(pickSrc, /\['user-changed-mind','interest-changed','stale','repeated-failures'\]\.includes\(cur\.abandonWhy\)/)
})

test('H1.6-giveup stageRunner 真路径: 第 5 次失败后的下一场由既有 finish 落账 abandoned 并按放下分支轻歇一场，0 模型/0 网络', async (t) => {
  const stageRunner = require('../src/main/companion/stageRunner')
  const { ws, id, lastFailAt } = fiveFailures(t)
  let clock = lastFailAt + 60e3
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
    sleep: async () => { clock += 1000 },
    userBusy: () => false,
    workGate: () => ({ ok: true }),
    fetchImpl: async () => { calls.fetch++; throw Error('network-forbidden') },
    spark: { claim: () => ({ ok: true }), release() { }, readGates: () => ({}) }
  })
  await runner.runSession()
  const rows = activity.recent({ dir: ws, limit: 80 })
  const abandoned = rows.filter((r) => r && r.op === 'finish' && r.activityId === id && r.status === 'abandoned' && r.abandonWhy === 'repeated-failures')
  assert.equal(abandoned.length, 1, 'existing activity.finish records exactly one abandon')
  assert.match(String(abandoned[0].progress && abandoned[0].progress.text), /写到第二段/, 'progress preserved in abandoned projection')
  assert.match(String(abandoned[0].progress.text), /放下|不硬写/)
  assert.equal(calls.model, 0, 'give-up light scene uses no model')
  assert.equal(calls.fetch, 0)
  assert.ok(calls.scene > 0, 'a real light scene follows the give-up')
  const st = runner.status()
  assert.equal(st.lastPlan && st.lastPlan.why, 'repeated-failures')
  assert.equal(st.lastPlan.kind, 'daze')
  const cur = activity.current(ws)
  assert.equal(cur.kind, 'daze')
  assert.equal(cur.status, 'done')
  assert.ok(!cur.deferredWriteId, 'abandoned draft is not put back on the resume pointer')
  // 后续不再把它当暂停稿找回
  assert.equal(activity.deferredWrite(ws, ROLE, false, clock), null)
  assert.equal(feedback.build({ wsDir: ws, now: clock }).abandon, false)
})
