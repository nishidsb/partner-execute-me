'use strict'
/**
 * H1.6-light-once regression.
 * 同一连续失败链最多完成一次有界轻歇；完成后的 rest 只由既有 activity finish 行推导，
 * 退避窗剩余时间走既有 wait 排期，重启/重载不重置，到 retryAt 才恢复原稿同一 activityId。
 * 未完成/被打断/异常/角色切换的 daze 不算已歇；既有阈值、放弃、断链与门禁顺序不删弱。
 * 全程临时合成工作区、假时钟与注入桩，无真实模型/网络/TTS。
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
const stageRunner = require('../src/main/companion/stageRunner')

const T = Date.parse('2026-12-19T14:00:00+08:00')
const ROLE = 'role-a'
const RESTED_WHY = 'write-backoff-wait'
const RESTED_LABEL = '两场没写成后已经歇过一口气，现在先安心等到点再回去试；稿子还在原处'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-once-'))
  const ws = path.join(root, 'role-a-workspace')
  fs.mkdirSync(ws, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return ws
}

function beginWrite (ws, { now = T, goal = { type: 'work-unit' }, artifact = true } = {}) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal })
  const opts = { dir: ws, now: now + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' }
  if (artifact) {
    const file = path.join(ws, '稿子检查点.md')
    fs.writeFileSync(file, '已经写下的第二段原稿。\n', 'utf8')
    opts.artifactRef = activity.artifactSnapshot(file, ws)
  }
  activity.step(p.activityId, opts)
  return p.activityId
}

function failWrite (ws, id, why, at) {
  const cur = activity.current(ws)
  if (!cur || cur.activityId !== id) {
    const restored = activity.deferredWrite(ws, ROLE, true, at - 1000)
    assert.ok(restored && restored.activityId === id, 'fixture restores the paused draft through the existing pointer')
  }
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  const r = activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在' })
  assert.ok(r && r.status === 'paused' && r.pauseWhy === why, 'fixture failure lands in the existing owner')
  return r
}

function twoFailures (t, options = {}) {
  const ws = workspace(t)
  const id = beginWrite(ws, options)
  const f1 = T + 3600e3
  failWrite(ws, id, 'gen-failed', f1)
  const f2 = f1 + feedback.RETRY_WAIT_MS + 1000
  failWrite(ws, id, 'empty-output', f2)
  return { ws, id, f1, f2, pre: activity.current(ws) }
}

function doneDaze (ws, id, { beginAt, finishAt = beginAt + 1000, kind = 'daze', link = true, status = 'done' } = {}) {
  const d = activity.begin({ dir: ws, kind, roleId: ROLE, now: beginAt, ...(link ? { deferWrite: true } : {}), reason: '轻歇', goal: { type: 'activity' } })
  assert.equal(d.deferredWriteId || null, link ? id : null)
  if (status === 'running') return d
  const out = activity.finish(d.activityId, {
    dir: ws,
    status,
    why: status === 'paused' ? 'interrupted' : status === 'abandoned' ? 'given-up' : '',
    now: finishAt,
    text: status === 'done' ? '发了会儿呆' : '这一场没做完'
  })
  assert.ok(out && out.status === status)
  return out
}

function pickBase (extra = {}) {
  return { now: T, isNight: false, gaming: false, writeAvailable: true, current: null, history: [], lastKinds: [], tastes: [], rand: () => 0.5, ...extra }
}

function createRunner (ws, clock, extra = {}, stageRunnerModule = stageRunner) {
  const calls = { model: 0, fetch: 0, say: 0, scene: [], done: 0, starts: 0, rest: 0, sleeps: [], thinking: 0 }
  const view = extra.view || { roleId: ROLE, ws, space: path.join(ws, 'her-space'), stageOn: true }
  const runner = stageRunnerModule.create({
    cfgGet: () => ({ stageOn: view.stageOn !== false, stageVoiceOn: false }),
    now: () => clock.now, monotonicNow: () => clock.now, rand: extra.rand || (() => 0.5),
    roleId: () => view.roleId, wsDir: () => view.ws, spaceDir: () => view.space,
    tastes: () => [], goals: () => null, projects: () => null,
    stage: {
      start () { calls.starts++ },
      done () { calls.done++ },
      scene (x) { calls.scene.push(x); if (extra.onScene) extra.onScene(x, calls) },
      thinking (text) { calls.thinking++; if (extra.onThinking) extra.onThinking(text, calls) },
      line () {}, appendText () {}, fileView () {}
    },
    llm: {
      chatStreamWriting: async (args) => {
        calls.model++
        return extra.onModel ? extra.onModel(args, calls) : { content: '' }
      },
      chatOnce: async () => { calls.model++; return { content: '' } },
      chatStreamAuto: async () => { calls.model++; return { content: '' } }
    },
    llmCfg: () => null,
    say: async () => { calls.say++; return null },
    sleep: async (ms) => { calls.sleeps.push(ms); clock.now += ms; if (extra.onSleep) await extra.onSleep(ms, calls) },
    userBusy: () => extra.busy ? !!extra.busy() : false,
    workGate: () => extra.gate ? extra.gate() : { ok: true },
    fetchImpl: async () => { calls.fetch++; throw Error('network-forbidden') },
    spark: { claim: () => ({ ok: true }), release () { }, readGates: () => ({}) },
    activity, needs: { rest () { calls.rest++ } },
    log: (m) => { if (extra.logs) extra.logs.push(String(m)) }
  })
  return { runner, calls, view }
}

function doneDazeRows (ws, id) {
  return activity.recent({ dir: ws, limit: 400 }).filter(r => r && r.op === 'finish' && r.kind === 'daze' && r.status === 'done' && r.deferredWriteId === id)
}

test('H1.6-light-once 真实调度: 第二败后只完成一次轻歇，其后按 wait 排期到 retryAt，才恢复原稿同一 activityId 并保留检查点；试笔失败转第 3 败 shelve', async (t) => {
  const { ws, id, f2, pre } = twoFailures(t)
  const clock = { now: f2 + 60e3 }
  const retryAt = f2 + feedback.LIGHT_BACKOFF_MS
  let atModel = null
  const h = createRunner(ws, clock, {
    onModel: async () => {
      atModel = { now: clock.now, current: activity.current(ws) }
      return { content: '' }
    }
  })
  const { runner, calls } = h

  assert.equal(feedback.build({ wsDir: ws, now: clock.now }).mode, 'light', 'before any real rest, the one light daze is still due')
  await runner.runSession()
  let st = runner.status()
  assert.equal(st.lastPlan.kind, 'daze')
  assert.equal(st.lastPlan.why, 'write-backoff-light')
  assert.equal(st.today, 1, 'one real completed daze')
  assert.equal(calls.scene.filter(x => x.kind === 'daze').length, 1)
  assert.equal(calls.model + calls.fetch + calls.say, 0, 'light daze uses no model/network/TTS')
  assert.equal(calls.rest, 1, 'completed daze settles through existing needs.rest')
  const daze = activity.current(ws)
  assert.equal(daze.kind, 'daze')
  assert.equal(daze.status, 'done')
  assert.equal(daze.deferredWriteId, id)
  const behind = activity.deferredWrite(ws, ROLE, false, clock.now)
  assert.ok(behind && behind.activityId === id && behind.status === 'paused')
  assert.deepEqual(behind.progress, pre.progress, 'daze did not change draft progress')
  assert.equal(behind.nextStep, pre.nextStep)
  assert.deepEqual(behind.artifactRef, pre.artifactRef)
  assert.equal(activity.artifactValid(behind.artifactRef), true)

  const afterRest = feedback.build({ wsDir: ws, now: clock.now, current: behind })
  assert.equal(afterRest.hold, true)
  assert.equal(afterRest.streak, 2)
  assert.equal(afterRest.mode, 'wait')
  assert.equal(afterRest.why, RESTED_WHY)
  assert.equal(afterRest.label, RESTED_LABEL)
  assert.equal(afterRest.retryAt, retryAt, 'rest does not extend or shorten the original 2h window')
  const waitPick = activityPick.pick(pickBase({ now: clock.now, current: behind, attempt: afterRest }))
  assert.equal(waitPick.kind, 'write')
  assert.equal(waitPick.wait, true)
  assert.equal(waitPick.why, RESTED_WHY)
  assert.equal(waitPick.retryAt, retryAt)
  assert.equal(waitPick.label, RESTED_LABEL)

  const waits = []
  let guard = 0
  while (clock.now < retryAt) {
    assert.ok(guard++ < 12, 'bounded wait schedule')
    st = runner.status()
    assert.ok(st.nextAt > clock.now)
    clock.now = st.nextAt
    assert.ok(clock.now <= retryAt, 'legal nextAt reaches retryAt without jumping past it')
    if (clock.now === retryAt) break
    const nowAt = clock.now
    const before = { today: st.today, scenes: calls.scene.length, model: calls.model, fetch: calls.fetch, say: calls.say, rest: calls.rest }
    await runner.runSession()
    waits.push(nowAt)
    st = runner.status()
    assert.equal(st.lastPlan.kind, 'write')
    assert.equal(st.lastPlan.why, RESTED_WHY)
    assert.equal(st.lastPlan.label, RESTED_LABEL)
    assert.equal(st.today, before.today, 'waiting is not a completed activity')
    assert.equal(calls.scene.length, before.scenes, 'wait starts no stage scene')
    assert.equal(calls.model, before.model)
    assert.equal(calls.fetch, before.fetch)
    assert.equal(calls.say, before.say)
    assert.equal(calls.rest, before.rest)
    assert.equal(st.nextAt, Math.max(nowAt + 60e3, Math.min(nowAt + 20 * 60e3, retryAt)), 'existing wait branch schedules the next check')
  }
  assert.ok(waits.length >= 2, 'multiple cooldown checks occurred inside the same 2h window')
  assert.equal(clock.now, retryAt)
  assert.equal(doneDazeRows(ws, id).length, 1)
  const justBefore = feedback.build({ wsDir: ws, now: retryAt - 1, current: behind })
  assert.equal(justBefore.hold, true)
  assert.equal(justBefore.mode, 'wait')
  assert.equal(justBefore.retryAt, retryAt)
  assert.equal(calls.model + calls.fetch + calls.say, 0, 'entire rest + wait period made zero model/network/TTS calls')

  const due = feedback.build({ wsDir: ws, now: retryAt, current: behind })
  assert.equal(due.hold, false)
  assert.equal(due.due, true)
  assert.equal(due.mode, '')
  assert.equal(due.dueNote, feedback.DUE_NOTES.light)
  await runner.runSession()
  assert.equal(calls.model, 1, 'only the due retry invokes the writing model')
  assert.ok(atModel && atModel.now === retryAt, 'the original draft resumed only at retryAt')
  assert.equal(atModel.current.activityId, id)
  assert.equal(atModel.current.kind, 'write')
  assert.equal(atModel.current.status, 'running')
  assert.deepEqual(atModel.current.progress, behind.progress, 'resume keeps exact progress; daze is not progress')
  assert.equal(atModel.current.nextStep, behind.nextStep)
  assert.deepEqual(atModel.current.artifactRef, behind.artifactRef)
  st = runner.status()
  assert.equal(st.lastPlan.kind, 'write')
  assert.equal(st.lastPlan.why, 'resume')
  assert.equal(st.today, 1, 'failed retry is not a completed activity')
  const afterRetry = activity.current(ws)
  assert.equal(afterRetry.activityId, id)
  assert.equal(afterRetry.status, 'paused')
  assert.equal(afterRetry.pauseWhy, 'empty-output')
  assert.deepEqual(afterRetry.artifactRef, pre.artifactRef)
  const rows = activity.recent({ dir: ws, limit: 400 })
  assert.equal(rows.filter(r => r.op === 'restore' && r.activityId === id).length, 1, 'existing deferredWrite restore happened once')
  assert.ok(rows.filter(r => r.op === 'resume' && r.activityId === id).length >= 1)
  assert.equal(doneDazeRows(ws, id).length, 1)

  const third = feedback.build({ wsDir: ws, now: clock.now + 1000 })
  assert.equal(third.activityId, id)
  assert.equal(third.streak, 3)
  assert.equal(third.hold, true)
  assert.equal(third.due, false)
  assert.equal(third.mode, 'shelve')
  assert.equal(third.why, 'write-shelved')
  assert.equal(third.retryAt, clock.now + feedback.SHELVE_MS, 'third real failure enters the 24h keep')
  const shelved = activityPick.pick(pickBase({ now: third.retryAt - 1, current: afterRetry, attempt: third }))
  assert.equal(shelved.wait, true)
  assert.equal(shelved.why, 'write-shelved')
})

test('H1.6-light-once 重启: 完成轻歇后销毁重建 runner、清 require.cache 重载三个模块，并从账本重建 current 仍只 wait，不重置成第二次 daze', async (t) => {
  const { ws, id, f2 } = twoFailures(t)
  const clock = { now: f2 + 60e3 }
  const first = createRunner(ws, clock)
  await first.runner.runSession()
  assert.equal(first.runner.status().lastPlan.why, 'write-backoff-light')
  assert.equal(first.calls.rest, 1)
  const dazeId = activity.current(ws).activityId
  first.runner.stop()
  assert.equal(doneDazeRows(ws, id).length, 1)

  const paths = ['/src/main/companion/attemptFeedback.js', '/src/main/companion/activityPick.js', '/src/main/companion/stageRunner.js']
    .map(s => path.join(APP, s))
  const saved = new Map(paths.map(p => [p, require.cache[p]]))
  try {
    for (const p of paths) delete require.cache[p]
    const freshFeedback = require(paths[0])
    const freshPick = require(paths[1])
    const freshRunner = require(paths[2])
    assert.notEqual(freshFeedback, feedback, 'attemptFeedback module was reloaded')
    assert.notEqual(freshPick, activityPick, 'activityPick module was reloaded')
    assert.notEqual(freshRunner, stageRunner, 'stageRunner module was reloaded')

    const secondClock = { now: clock.now }
    const second = createRunner(ws, secondClock, {}, freshRunner)
    assert.equal(second.runner.status().today, 0, 'fresh runner has no in-memory today carryover')
    await second.runner.runSession()
    let st = second.runner.status()
    assert.equal(st.lastPlan.kind, 'write')
    assert.equal(st.lastPlan.why, RESTED_WHY)
    assert.equal(st.today, 0)
    assert.equal(second.calls.scene.length, 0)
    assert.equal(second.calls.model + second.calls.fetch + second.calls.say + second.calls.rest, 0)
    assert.equal(st.nextAt, Math.max(secondClock.now + 60e3, Math.min(secondClock.now + 20 * 60e3, f2 + feedback.LIGHT_BACKOFF_MS)))
    const behind = activity.deferredWrite(ws, ROLE, false, secondClock.now)
    assert.ok(behind && behind.activityId === id)
    const reloaded = freshFeedback.build({ wsDir: ws, now: secondClock.now, current: behind })
    assert.equal(reloaded.hold, true)
    assert.equal(reloaded.mode, 'wait')
    assert.equal(reloaded.why, RESTED_WHY)
    assert.equal(reloaded.retryAt, f2 + feedback.LIGHT_BACKOFF_MS)
    const repick = freshPick.pick(pickBase({ now: secondClock.now, current: behind, attempt: reloaded }))
    assert.equal(repick.wait, true)
    assert.equal(repick.why, RESTED_WHY)
    assert.equal(doneDazeRows(ws, id).length, 1, 'reload does not record another daze')
    assert.equal(activity.current(ws).activityId, dazeId)

    // Simulate current.json loss on restart: the existing owner rebuilds the same done daze from its ledger.
    fs.rmSync(activity.currentFile(ws))
    const rebuilt = activity.rebuildFromLedger(ws)
    assert.equal(rebuilt.kind, 'daze')
    assert.equal(rebuilt.status, 'done')
    assert.equal(rebuilt.deferredWriteId, id)
    const afterRebuild = freshFeedback.build({ wsDir: ws, now: secondClock.now, current: activity.deferredWrite(ws, ROLE, false, secondClock.now) })
    assert.equal(afterRebuild.mode, 'wait')
    assert.equal(afterRebuild.why, RESTED_WHY)
    secondClock.now = st.nextAt
    await second.runner.runSession()
    st = second.runner.status()
    assert.equal(st.lastPlan.why, RESTED_WHY)
    assert.equal(second.calls.scene.length, 0)
    assert.equal(second.calls.rest, 0)
    assert.equal(doneDazeRows(ws, id).length, 1)
  } finally {
    for (const p of paths) {
      if (saved.get(p)) require.cache[p] = saved.get(p)
      else delete require.cache[p]
    }
  }
})

test('H1.6-light-once 证据边界: 只认 linked daze 的真实 done 且 lastFailAt<=at<=now；running/paused/abandoned/错 kind/无指针/错稿/过早/未来均不算 rested；旧账本多条 done 任一满足即等待', (t) => {
  const light = (ws, f2, pre, now, name) => {
    const fb = feedback.build({ wsDir: ws, now, current: pre })
    assert.equal(fb.hold, true, name + ': still holding')
    assert.equal(fb.streak, 2, name + ': failure chain unchanged')
    assert.equal(fb.mode, 'light', name + ': only a real completed linked daze counts')
    assert.equal(fb.why, 'write-backoff-light', name)
    assert.equal(fb.retryAt, f2 + feedback.LIGHT_BACKOFF_MS, name + ': retryAt unchanged')
    return fb
  }
  const wait = (ws, f2, pre, now, name) => {
    const fb = feedback.build({ wsDir: ws, now, current: pre })
    assert.equal(fb.hold, true, name)
    assert.equal(fb.streak, 2, name)
    assert.equal(fb.mode, 'wait', name)
    assert.equal(fb.why, RESTED_WHY, name)
    assert.equal(fb.label, RESTED_LABEL, name)
    assert.equal(fb.retryAt, f2 + feedback.LIGHT_BACKOFF_MS, name)
    return fb
  }

  {
    const { ws, id, f2, pre } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, status: 'running' })
    assert.equal(activity.current(ws).status, 'running')
    light(ws, f2, pre, f2 + 60e3, 'unfinished running daze')
  }
  for (const status of ['paused', 'abandoned']) {
    const { ws, id, f2, pre } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000, status })
    assert.equal(activity.current(ws).status, status)
    light(ws, f2, pre, f2 + 60e3, 'non-done ' + status + ' daze')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    const other = doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000, kind: 'files' })
    assert.equal(other.kind, 'files')
    assert.equal(other.status, 'done')
    assert.equal(other.deferredWriteId, id)
    light(ws, f2, pre, f2 + 60e3, 'done files activity is not daze')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    const d = doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000, link: false })
    assert.ok(!d.deferredWriteId)
    light(ws, f2, pre, f2 + 60e3, 'daze without deferredWriteId')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    const a = activity.begin({ dir: ws, kind: 'daze', roleId: ROLE, now: f2 - 2000, deferWrite: true, reason: '轻歇' })
    const d = activity.finish(a.activityId, { dir: ws, status: 'done', now: f2 - 1, text: '发了会儿呆' })
    assert.equal(d.deferredWriteId, id)
    light(ws, f2, pre, f2 + 60e3, 'daze completed before latest failure')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 5000 })
    light(ws, f2, pre, f2 + 4999, 'daze completion timestamp is in the future relative to build now')
    wait(ws, f2, pre, f2 + 5000, 'completion at now is included')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2, finishAt: f2 })
    wait(ws, f2, pre, f2, 'completion at lastFailAt is included')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    const otherId = beginWrite(ws, { now: f2 + 10, artifact: false })
    failWrite(ws, otherId, 'empty-output', f2 + 5000)
    const d = activity.begin({ dir: ws, kind: 'daze', roleId: ROLE, now: f2 + 6000, deferWrite: true, reason: '为另一份稿子歇口气' })
    activity.finish(d.activityId, { dir: ws, status: 'done', now: f2 + 7000, text: '发了会儿呆' })
    assert.equal(d.deferredWriteId, otherId)
    assert.notEqual(otherId, id)
    light(ws, f2, pre, f2 + 60e3, 'daze linked to another draft')
  }
  {
    const { ws, id, f2, pre } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000 })
    const second = activity.begin({ dir: ws, kind: 'daze', roleId: ROLE, now: f2 + 3000, deferWrite: true, reason: '旧账本里又一次完成' })
    assert.equal(second.deferredWriteId, id, 'existing pointer carries over from previous light scene')
    activity.finish(second.activityId, { dir: ws, status: 'done', now: f2 + 4000, text: '发了会儿呆' })
    assert.equal(doneDazeRows(ws, id).length, 2)
    wait(ws, f2, pre, f2 + 60e3, 'legacy ledger with multiple completed dazes for same draft')
  }
})

test('H1.6-light-once 反例: busy/userBusy、workGate、sleep 异常、stage.thinking 异常、角色切换/epoch 打断的 daze 不算已歇，needs.rest=0、原稿与账本不变，下一正常场仍只完成一次轻歇', async (t) => {
  const variants = ['busy', 'gate', 'sleep-throw', 'thinking-throw', 'role-switch']
  for (const variant of variants) {
    const { ws, id, f2, pre } = twoFailures(t)
    const clock = { now: f2 + 60e3 }
    const wsB = path.join(path.dirname(ws), 'role-b-workspace')
    const view = { roleId: ROLE, ws, space: path.join(ws, 'her-space'), stageOn: true }
    const control = { busy: false, gate: { ok: true }, n: 0, throwSleep: variant === 'sleep-throw', throwThink: variant === 'thinking-throw' }
    let h = null
    const extra = {
      view,
      busy: () => control.busy,
      gate: () => control.gate,
      logs: [],
      onSleep: async () => {
        control.n++
        if (variant === 'busy' && control.n === 3) control.busy = true
        if (variant === 'gate' && control.n === 3) control.gate = { ok: false, why: 'resource-gate' }
        if (variant === 'sleep-throw' && control.n === 3) {
          control.throwSleep = false
          throw Object.assign(new Error('injected-sleep-failure'), { code: 'EIO' })
        }
        if (variant === 'role-switch' && control.n === 3) {
          h.view.roleId = 'role-b'
          h.view.ws = wsB
          h.view.space = path.join(wsB, 'her-space')
          h.runner.invalidate('role-switch')
        }
      },
      onThinking: (text) => {
        if (variant === 'thinking-throw' && control.throwThink) {
          control.throwThink = false
          throw new Error('injected-thinking-failure')
        }
      }
    }
    h = createRunner(ws, clock, extra)
    const originalRows = activity.recent({ dir: ws, limit: 400 }).filter(r => r.activityId === id)
    assert.ok(originalRows.length > 0)

    await h.runner.runSession()
    assert.equal(h.calls.model + h.calls.fetch + h.calls.say, 0, variant + ': interrupted daze never calls model/network/TTS')
    assert.equal(h.calls.done, 1, variant + ': stage.done still closes display')
    assert.equal(h.calls.rest, 0, variant + ': unfinished daze must not settle needs.rest')
    const cur = activity.current(ws)
    assert.equal(cur.kind, 'daze', variant)
    assert.equal(cur.status, 'paused', variant + ': unfinished daze lands paused')
    assert.equal(cur.deferredWriteId, id, variant)
    const expectedWhy = { busy: 'user-talking', gate: 'resource-gate', 'sleep-throw': 'interrupted', 'thinking-throw': 'interrupted', 'role-switch': 'role-switch' }[variant]
    assert.equal(cur.pauseWhy, expectedWhy, variant)
    assert.equal(doneDazeRows(ws, id).length, 0, variant + ': no done daze linked to draft')
    const behind = activity.deferredWrite(ws, ROLE, false, clock.now)
    assert.ok(behind && behind.activityId === id, variant + ': original draft still reachable through existing pointer')
    assert.equal(behind.status, 'paused')
    assert.deepEqual(behind.progress, pre.progress, variant + ': progress untouched')
    assert.equal(behind.nextStep, pre.nextStep, variant)
    assert.deepEqual(behind.artifactRef, pre.artifactRef, variant)
    assert.equal(activity.artifactValid(behind.artifactRef), true, variant + ': checkpoint artifact intact')
    assert.deepEqual(activity.recent({ dir: ws, limit: 400 }).filter(r => r.activityId === id), originalRows, variant + ': draft ledger trajectory untouched by unfinished daze')
    const stillLight = feedback.build({ wsDir: ws, now: clock.now, current: behind })
    assert.equal(stillLight.hold, true, variant)
    assert.equal(stillLight.mode, 'light', variant + ': interrupted daze does not consume the one rest')
    assert.equal(stillLight.why, 'write-backoff-light', variant)
    if (variant === 'role-switch') {
      assert.equal(fs.existsSync(path.join(wsB, 'pc', 'activity')), false, 'old role switch never starts or settles work in the new role workspace')
    }

    // Restore normal conditions and schedule the next normal session.
    if (variant === 'busy') control.busy = false
    if (variant === 'gate') control.gate = { ok: true }
    if (variant === 'role-switch') {
      h.view.roleId = ROLE
      h.view.ws = ws
      h.view.space = path.join(ws, 'her-space')
      h.runner.invalidate('role-switch-back')
    } else {
      clock.now = h.runner.status().nextAt
    }
    const scenesBefore = h.calls.scene.length
    await h.runner.runSession()
    const st = h.runner.status()
    assert.equal(st.lastPlan.kind, 'daze', variant + ': next normal session can still take its one light rest')
    assert.equal(st.lastPlan.why, 'write-backoff-light', variant)
    assert.equal(h.calls.scene.length, scenesBefore + 1, variant)
    assert.equal(h.calls.rest, 1, variant + ': only the truly completed daze settles rest')
    assert.equal(h.calls.model + h.calls.fetch + h.calls.say, 0, variant)
    const done = activity.current(ws)
    assert.equal(done.kind, 'daze', variant)
    assert.equal(done.status, 'done', variant)
    assert.equal(done.deferredWriteId, id, variant)
    assert.equal(doneDazeRows(ws, id).length, 1, variant)
    assert.deepEqual(activity.recent({ dir: ws, limit: 400 }).filter(r => r.activityId === id), originalRows, variant + ': completing a separate daze does not rewrite draft rows')
    const after = activity.deferredWrite(ws, ROLE, false, clock.now)
    assert.deepEqual(after.progress, pre.progress, variant)
    assert.deepEqual(after.artifactRef, pre.artifactRef, variant)
    const rested = feedback.build({ wsDir: ws, now: clock.now, current: after })
    assert.equal(rested.mode, 'wait', variant)
    assert.equal(rested.why, RESTED_WHY, variant)
    clock.now = Math.max(clock.now, st.nextAt)
    const scenesAfterDone = h.calls.scene.length
    await h.runner.runSession()
    assert.equal(h.runner.status().lastPlan.why, RESTED_WHY, variant)
    assert.equal(h.calls.scene.length, scenesAfterDone, variant)
    assert.equal(h.calls.rest, 1, variant)
  }
})

test('H1.6-light-once 阈值与放弃: 第一败 30m wait keep；普通手记五败仍 abandoned/repeated-failures + 一次放下轻歇后转做别的；项目稿五败不放弃仍 24h shelve wait', async (t) => {
  // 第一败：30 分钟 keep，不轻歇。
  {
    const ws = workspace(t)
    const id = beginWrite(ws)
    const f1 = T + 3600e3
    failWrite(ws, id, 'gen-failed', f1)
    const first = feedback.build({ wsDir: ws, now: f1 + 60e3 })
    assert.equal(first.hold, true)
    assert.equal(first.streak, 1)
    assert.equal(first.mode, 'wait')
    assert.equal(first.why, 'write-retry-wait')
    assert.equal(first.retryAt, f1 + feedback.RETRY_WAIT_MS)
    assert.equal(feedback.build({ wsDir: ws, now: first.retryAt - 1 }).hold, true)
    const due = feedback.build({ wsDir: ws, now: first.retryAt })
    assert.equal(due.hold, false)
    assert.equal(due.dueNote, feedback.DUE_NOTES.wait)
    const plan = activityPick.pick(pickBase({ now: f1 + 60e3, current: activity.current(ws), attempt: first }))
    assert.equal(plan.wait, true)
    assert.equal(plan.why, 'write-retry-wait')
  }
  // 普通手记：真实经过一次轻歇后继续按阈值失败到第 5 次；旧 done daze 不影响后续 24h / abandon。
  {
    const ws = workspace(t)
    const id = beginWrite(ws)
    let at = T + 3600e3
    const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
    const times = []
    let third = null
    let fourth = null
    for (let i = 0; i < 5; i++) {
      failWrite(ws, id, i % 2 ? 'empty-output' : 'gen-failed', at)
      times.push(at)
      if (i === 1) doneDaze(ws, id, { beginAt: at + 1000, finishAt: at + 2000 })
      if (i === 2) third = feedback.build({ wsDir: ws, now: at + 1000 })
      if (i === 3) fourth = feedback.build({ wsDir: ws, now: at + 1000 })
      at += (spans[i] || feedback.SHELVE_MS) + 1000
    }
    assert.equal(doneDazeRows(ws, id).length, 1)
    assert.equal(third.streak, 3)
    assert.equal(third.mode, 'shelve')
    assert.equal(third.hold, true)
    assert.equal(third.retryAt, times[2] + feedback.SHELVE_MS, 'third failure keeps 24h even after an earlier completed light rest')
    assert.equal(fourth.streak, 4)
    assert.equal(fourth.mode, 'shelve')
    assert.equal(fourth.hold, true)
    assert.equal(fourth.abandon, false)
    assert.equal(fourth.retryAt, times[3] + feedback.SHELVE_MS, 'third and fourth failures both keep 24h')
    const lastFailAt = times[4]
    const fifth = feedback.build({ wsDir: ws, now: lastFailAt + 1000 })
    assert.equal(fifth.streak, 5)
    assert.equal(fifth.abandon, true)
    assert.equal(fifth.hold, false)
    assert.equal(fifth.due, false)
    assert.equal(fifth.why, 'write-repeated-failures')
    assert.equal(fifth.label, feedback.ABANDON_LABEL)
    assert.equal(fifth.activityId, id)
    assert.equal(activity.current(ws).status, 'paused', 'pure feedback has not yet written abandoned')

    const clock = { now: lastFailAt + 60e3 }
    const h = createRunner(ws, clock)
    await h.runner.runSession()
    let st = h.runner.status()
    assert.equal(st.lastPlan.kind, 'daze')
    assert.equal(st.lastPlan.why, 'repeated-failures')
    assert.equal(st.today, 1)
    assert.equal(h.calls.rest, 1)
    assert.equal(h.calls.model, 0, 'the after-abandon light scene makes no writing call')
    assert.equal(h.calls.fetch + h.calls.say, 0)
    const abandoned = activity.recent({ dir: ws, limit: 400 }).filter(r => r.op === 'finish' && r.activityId === id && r.status === 'abandoned' && r.abandonWhy === 'repeated-failures')
    assert.equal(abandoned.length, 1)
    assert.match(abandoned[0].progress.text, /写到第二段/)
    assert.match(abandoned[0].progress.text, /放下|不硬写/)
    let cur = activity.current(ws)
    assert.equal(cur.kind, 'daze')
    assert.equal(cur.status, 'done')
    assert.ok(!cur.deferredWriteId, 'abandoned draft is not put back onto resume pointer')
    assert.equal(activity.deferredWrite(ws, ROLE, false, clock.now), null)
    assert.equal(feedback.build({ wsDir: ws, now: clock.now }).abandon, false)
    assert.equal(feedback.build({ wsDir: ws, now: clock.now }).hold, false)

    // 放下后的这一场轻歇只发生一次；下一场正常冷却后做别的事，不再 repeated-failures/daze。
    clock.now = st.nextAt
    await h.runner.runSession()
    st = h.runner.status()
    assert.equal(st.lastPlan.kind, 'write', 'ordinary env choice with deterministic rand does something else')
    assert.equal(st.lastPlan.why, 'env')
    assert.notEqual(st.lastPlan.why, 'repeated-failures')
    assert.equal(h.calls.rest, 1, 'no repeated consolation daze')
    assert.equal(h.calls.model, 1)
    cur = activity.current(ws)
    assert.notEqual(cur.activityId, id)
    assert.equal(cur.kind, 'write')
  }
  // 项目稿：同样五败不落 abandoned，第 5 次起继续 24h shelve wait（真实 runner 不启场景）。
  {
    const ws = workspace(t)
    const id = beginWrite(ws, { goal: { type: 'project', projectId: 'p1' } })
    let at = T + 3600e3
    const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
    let lastFailAt = 0
    for (let i = 0; i < 5; i++) {
      lastFailAt = at
      failWrite(ws, id, 'gen-failed', at)
      at += (spans[i] || feedback.SHELVE_MS) + 1000
    }
    const project = feedback.build({ wsDir: ws, now: lastFailAt + 1000 })
    assert.equal(project.streak, 5)
    assert.equal(project.abandon, false, 'project writing never auto-abandons')
    assert.equal(project.hold, true)
    assert.equal(project.mode, 'shelve')
    assert.equal(project.why, 'write-shelved')
    assert.equal(project.retryAt, lastFailAt + feedback.SHELVE_MS)
    const clock = { now: lastFailAt + 60e3 }
    const h = createRunner(ws, clock)
    await h.runner.runSession()
    const st = h.runner.status()
    assert.equal(st.lastPlan.kind, 'write')
    assert.equal(st.lastPlan.why, 'write-shelved')
    assert.equal(st.today, 0)
    assert.equal(h.calls.scene.length + h.calls.model + h.calls.fetch + h.calls.say + h.calls.rest, 0)
    const cur = activity.current(ws)
    assert.equal(cur.activityId, id)
    assert.equal(cur.status, 'paused')
    assert.equal(activity.recent({ dir: ws, limit: 400 }).filter(r => r.activityId === id && r.status === 'abandoned').length, 0)
  }
})

test('H1.6-light-once 断链: 完成后已 rested，原稿遇到用户打断/回来/游戏/角色切换/重启对账/真实进展/完成/放弃仍清零或断链，不因旧 done daze 继续等待', (t) => {
  for (const why of ['user-talking', 'user-interrupt', 'human-return', 'game', 'role-switch', 'activity-changed', 'app-restart', 'artifact-conflict']) {
    const { ws, id, f2 } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000 })
    let now = f2 + 60e3
    const before = feedback.build({ wsDir: ws, now, current: activity.deferredWrite(ws, ROLE, false, now) })
    assert.equal(before.mode, 'wait')
    const restored = activity.deferredWrite(ws, ROLE, true, f2 + 3000)
    assert.equal(restored.activityId, id)
    activity.resume(id, { dir: ws, now: f2 + 4000 })
    const ended = activity.finish(id, { dir: ws, status: 'paused', why, now: f2 + 5000, text: '这一场被叫停，不是失败' })
    assert.equal(ended.status, 'paused')
    now = f2 + 60e3
    const after = feedback.build({ wsDir: ws, now })
    assert.equal(after.hold, false, 'non-failure break clears chain: ' + why)
    assert.equal(after.streak, 0)
    assert.equal(after.mode, '')
    assert.equal(after.why, '')
    assert.equal(after.retryAt, 0)
  }
  for (const [status, why] of [['done', ''], ['abandoned', 'given-up']]) {
    const { ws, id, f2 } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000 })
    assert.equal(activity.deferredWrite(ws, ROLE, true, f2 + 3000).activityId, id)
    activity.resume(id, { dir: ws, now: f2 + 4000 })
    const ended = activity.finish(id, { dir: ws, status, why, now: f2 + 5000, text: status === 'done' ? '真正写完了这一段' : '主动放下' })
    assert.equal(ended.status, status)
    const after = feedback.build({ wsDir: ws, now: f2 + 60e3 })
    assert.equal(after.hold, false, status + ' clears even a previously rested chain')
    assert.equal(after.abandon, false)
    assert.equal(after.due, false)
    assert.equal(after.streak, 0)
  }
  // 真实进展收尾（interrupted 但文本是实际写下新内容）与普通非失败一样清零。
  {
    const { ws, id, f2 } = twoFailures(t)
    doneDaze(ws, id, { beginAt: f2 + 1000, finishAt: f2 + 2000 })
    activity.deferredWrite(ws, ROLE, true, f2 + 3000)
    activity.resume(id, { dir: ws, now: f2 + 4000 })
    activity.finish(id, { dir: ws, status: 'paused', why: 'interrupted', now: f2 + 5000, text: '在《小屏幕手记.md》里写了新的一段' })
    const after = feedback.build({ wsDir: ws, now: f2 + 60e3 })
    assert.equal(after.hold, false)
    assert.equal(after.streak, 0)
  }
})

test('H1.6-light-once 顺序与资源: 夜间/全屏/过载/停滞后轻歇仍先于 attempt；rested wait 仍在余温前；workGate/stageOn 资源授权门先拦下且不产生场景/模型/daze，不写新字段/账本/定时器/调用', async (t) => {
  const { ws, id, f2, pre } = twoFailures(t)
  const light = feedback.build({ wsDir: ws, now: f2 + 60e3 })
  assert.equal(light.mode, 'light')
  const cur = activity.current(ws)
  const night = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: light, isNight: true }))
  assert.equal(night.why, 'night')
  assert.equal(night.tier, 3)
  const game = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: light, gaming: true }))
  assert.equal(game.why, 'gaming')
  for (const why of ['overloaded', 'fatigue-checkpoint']) {
    const gated = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: light, vitalityGate: { mode: 'light', kind: 'daze', why, label: why } }))
    assert.equal(gated.why, why)
    assert.equal(gated.tier, 0)
  }
  const both = activityPick.pick(pickBase({ now: f2 + 60e3, current: cur, attempt: light, afterglow: { mode: 'settle', why: 'annoyed', label: '烦' } }))
  assert.equal(both.kind, 'daze')
  assert.equal(both.why, 'write-backoff-light', 'light attempt remains ahead of afterglow settle')

  // 未 rested：资源/授权门先于轻歇，不允许时什么也不启动、不改稿子。
  const clock = { now: f2 + 60e3 }
  let gate = { ok: false, why: 'resource-gate' }
  const h = createRunner(ws, clock, { gate: () => gate })
  h.view.stageOn = false
  await h.runner.runSession()
  assert.equal(h.calls.scene.length + h.calls.model + h.calls.fetch + h.calls.say + h.calls.rest, 0)
  assert.equal(h.runner.status().today, 0)
  assert.equal(feedback.build({ wsDir: ws, now: clock.now }).mode, 'light')
  h.view.stageOn = true
  await h.runner.runSession()
  assert.equal(h.calls.scene.length, 0, 'workGate still blocks before picking a light rest')
  assert.equal(h.calls.model + h.calls.fetch + h.calls.say + h.calls.rest, 0)
  assert.equal(h.runner.status().today, 0)
  assert.equal(activity.current(ws).activityId, id)
  assert.equal(activity.current(ws).status, 'paused')
  gate = { ok: true }
  await h.runner.runSession()
  assert.equal(h.runner.status().lastPlan.why, 'write-backoff-light')
  assert.equal(h.calls.rest, 1)
  assert.equal(doneDazeRows(ws, id).length, 1)

  // 已 rested：正式 wait 计划不受硬/软门顺序翻转；晚/全屏/负荷仍优先，余温不能把 wait 变成场景。
  const restedNow = clock.now
  const behind = activity.deferredWrite(ws, ROLE, false, restedNow)
  const rested = feedback.build({ wsDir: ws, now: restedNow, current: behind })
  assert.equal(rested.mode, 'wait')
  const restedPick = pickBase({ now: restedNow, current: behind, attempt: rested })
  assert.equal(activityPick.pick({ ...restedPick, isNight: true }).why, 'night')
  assert.equal(activityPick.pick({ ...restedPick, gaming: true }).why, 'gaming')
  assert.equal(activityPick.pick({ ...restedPick, vitalityGate: { mode: 'light', kind: 'daze', why: 'overloaded', label: '过载' } }).why, 'overloaded')
  const waited = activityPick.pick({ ...restedPick, writeAvailable: false, afterglow: { mode: 'settle', why: 'annoyed', label: '烦' } })
  assert.equal(waited.wait, true)
  assert.equal(waited.why, RESTED_WHY, 'wait still ahead of afterglow and survives write-unavailable')
  const legacy = activityPick.pick({ now: restedNow, isNight: false, gaming: false, writeAvailable: true, current: behind, history: [], lastKinds: [], tastes: [], rand: () => 0.99 })
  assert.equal(legacy.why, 'resume')
  assert.equal(legacy.resumeFrom.activityId, id)

  // attemptFeedback 源码保护：只读、无模型/网络/TTS/定时器/写入；无新 schema 字段。
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.ok(!/chatStream|chatOnce|fetch\(|synthesize|setInterval|setTimeout|writeFileSync|appendFileSync/.test(src))
  const current = activity.current(ws)
  assert.ok(!('failStreak' in current) && !('attempts' in current) && !('lightRestCount' in current))
})
