'use strict'
/**
 * H1.6-trouble regression.
 * 一次真实写作失败留下检查点后，只在既有 expression 台账登记一条有界「可提困难」候选：
 * 每角色每本地日至多一条、45 分钟内有效、只给固定失败原因与「写下的还在原处，不代表写完了」，
 * 不说旧 progress 正文、不 poke、不催问；成功后收起，未说/过期自然咽回去。
 * 非失败暂停、完成/放下/运行中、非写作、项目稿、坏/缺身份、未来时间与未知原因都不产生候选。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const activity = require('../src/main/companion/activity')
const expression = require('../src/main/companion/expression')
const returns = require('../src/main/companion/activityReturn')
const feedback = require('../src/main/companion/attemptFeedback')
const stageRunner = require('../src/main/companion/stageRunner')

const T = Date.parse('2026-12-19T22:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-trouble-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function paused (ws, why, at, extra = {}) {
  return {
    activityId: 'act_fail', kind: 'write', status: 'paused', roleId: ROLE, workspace: ws, goal: { type: 'work-unit' },
    pauseWhy: why, finishedAt: at, updatedAt: at, progress: { text: ' SecretProse：小时候的蝉声写到第二段', at }, ...extra
  }
}

test('H1.6-trouble: 七种真实写作失败各登记一条有界候选；固定原因不泄漏旧正文；45 分钟后不补演；每角色每日最多一条', (t) => {
  const k = expression.KINDS['activity-trouble']
  assert.ok(k)
  assert.equal(k.priority, 2)
  assert.equal(k.maxPerDay, 1)
  assert.equal(k.ttlMs, 45 * 60e3)
  assert.equal(k.intent, 'share')
  const expected = {
    'gen-failed': /模型没有给出可用的结果/,
    'empty-output': /写出来的内容是空的/,
    'save-failed': /这一次没能保存进文件/,
    'duplicate-output': /写出来的内容和之前重复了/,
    'phase-save-failed': /这一阶段的写作进展没保存成功/,
    'local-writing-paused': /写作没有完成，只保留到上次保存的进度/,
    'local-4b-writing-unavailable': /当时没有可用的写作通道/
  }
  for (const [why, re] of Object.entries(expected)) {
    const ws = workspace(t)
    const item = returns.raiseTrouble(paused(ws, why, T), { now: T + 1000 })
    assert.ok(item, why + ' should raise candidate')
    assert.equal(item.kind, 'activity-trouble')
    assert.equal(item.roleId, ROLE)
    assert.equal(item.workspace, ws)
    assert.equal(item.status, 'pending')
    assert.equal(item.sourceAt, T)
    assert.equal(item.expiresAt, T + 45 * 60e3)
    assert.match(item.id, /^trouble:role-a:\d{4}-\d{2}-\d{2}$/)
    assert.match(item.data.note, re, why)
    assert.match(item.data.note, /写下的还在原处，不代表写完了/)
    assert.equal(item.data.activityId, 'act_fail')
    assert.ok(!/SecretProse|小时候|蝉声/.test(JSON.stringify(item)), 'candidate must not carry old progress prose')
    const block = expression.pendingBlock({ dir: ws, now: T + 1000 })
    assert.match(block, /刚才没写成/)
    assert.match(block, /可以轻轻提一句/)
    assert.match(block, /别追着说/)
    assert.match(block, /也别把这次说成做成了/)
    assert.ok(!/SecretProse|小时候|蝉声/.test(block))
    assert.equal(expression.pendingBlock({ dir: ws, now: T + 1000, includeActivity: false }), '', '直接聊天不重复塞活动候选')
    const due = expression.due({ dir: ws, now: T + 1000, kinds: ['activity-trouble'] })
    assert.equal(due.length, 1)
    assert.equal(due[0].id, item.id)
    // 过期不补演
    assert.equal(expression.pendingBlock({ dir: ws, now: T + 45 * 60e3 + 1 }), '')
    assert.equal(expression.due({ dir: ws, now: T + 45 * 60e3 + 1, kinds: ['activity-trouble'] }).length, 0)
    // 同一角色同一本地日第二次真实失败不再新增候选
    const again = returns.raiseTrouble(paused(ws, 'empty-output', T + 10 * 60e3), { now: T + 10 * 60e3 + 1000 })
    assert.equal(again, null)
    assert.equal(expression.list({ dir: ws }).filter(i => i.kind === 'activity-trouble').length, 1)
  }
})

test('H1.6-trouble 配对反例：非失败暂停/完成/放下/运行中/非写作/项目稿/坏身份/未来时间/未知原因不产生；成功后收起', (t) => {
  for (const why of ['user-talking', 'user-interrupt', 'human-return', 'game', 'role-switch', 'app-restart', 'interrupted', 'artifact-conflict', 'paused', 'unknown-why', '']) {
    const ws = workspace(t)
    assert.equal(returns.raiseTrouble(paused(ws, why, T), { now: T + 1000 }), null, 'non-failure pause must not raise: ' + JSON.stringify(why))
  }
  for (const status of ['done', 'abandoned', 'running']) {
    const ws = workspace(t)
    assert.equal(returns.raiseTrouble(paused(ws, 'gen-failed', T, { status }), { now: T + 1000 }), null, 'only paused checkpoint: ' + status)
  }
  for (const kind of ['files', 'cook', 'daze', 'bili']) {
    const ws = workspace(t)
    assert.equal(returns.raiseTrouble(paused(ws, 'gen-failed', T, { kind }), { now: T + 1000 }), null, 'only write: ' + kind)
  }
  const wProj = workspace(t)
  assert.equal(returns.raiseTrouble(paused(wProj, 'gen-failed', T, { goal: { type: 'project', projectId: 'p1' } }), { now: T + 1000 }), null, 'project draft stays with project lifecycle')
  for (const bad of [{ roleId: '' }, { workspace: '' }, { finishedAt: 0, updatedAt: 0 }, { finishedAt: T + 5000 }, { finishedAt: undefined, updatedAt: undefined }]) {
    const ws = workspace(t)
    assert.equal(returns.raiseTrouble(paused(ws, 'gen-failed', T, bad), { now: T + 1000 }), null, 'invalid identity/time: ' + JSON.stringify(bad))
  }
  assert.equal(returns.raiseTrouble(null, { now: T }), null)
  // 成功/明确放下或另一份稿完成：只收起匹配该 activityId 的候选
  const ws = workspace(t)
  const item = returns.raiseTrouble(paused(ws, 'gen-failed', T, { activityId: 'act_A' }), { now: T + 1000 })
  assert.ok(item)
  assert.equal(returns.clearTrouble({ activityId: 'act_B', roleId: ROLE, workspace: ws, status: 'done' }, { now: T + 2000 }), 0)
  assert.equal(expression.due({ dir: ws, now: T + 2000, kinds: ['activity-trouble'] }).length, 1)
  assert.equal(returns.clearTrouble({ activityId: 'act_A', roleId: ROLE, workspace: ws, status: 'done' }, { now: T + 3000 }), 1)
  assert.equal(expression.due({ dir: ws, now: T + 3000, kinds: ['activity-trouble'] }).length, 0)
  const row = expression.list({ dir: ws }).find(i => i.id === item.id)
  assert.equal(row.status, 'dropped')
  assert.equal(row.dropWhy, 'activity-resolved')
  assert.equal(returns.clearTrouble({ activityId: 'act_A', roleId: ROLE, workspace: ws }, { now: T + 4000 }), 0)
  assert.equal(returns.clearTrouble({ activityId: '', roleId: ROLE, workspace: ws }), 0)
})

test('H1.6-trouble stageRunner 真路径: 第 5 次失败后由既有放弃分支回调宿主收起当日候选；0 模型/0 网络', async (t) => {
  const ws = workspace(t)
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now: T, reason: '想写点东西', nextStep: '接着写', goal: { type: 'work-unit' } })
  activity.step(p.activityId, { dir: ws, now: T + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
  let at = T + 3600e3
  for (let i = 0; i < 5; i++) {
    try { activity.resume(p.activityId, { dir: ws, now: at - 500 }) } catch { }
    activity.finish(p.activityId, { dir: ws, status: 'paused', why: i % 2 ? 'empty-output' : 'gen-failed', now: at, waitMs: 0, text: '这次没写进去，上次写好的还在' })
    at += (spans[i] || feedback.SHELVE_MS) + 1000
  }
  const failCur = activity.current(ws)
  assert.equal(failCur.status, 'paused')
  const item = returns.raiseTrouble(failCur, { now: failCur.finishedAt + 1000 })
  assert.ok(item && item.kind === 'activity-trouble')
  assert.equal(expression.due({ dir: ws, now: failCur.finishedAt + 1000, kinds: ['activity-trouble'] }).length, 1)
  let clock = failCur.finishedAt + 60e3
  const calls = { model: 0, fetch: 0, outcomes: [], cleared: 0 }
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    now: () => clock, monotonicNow: () => clock, rand: () => 0.5,
    roleId: () => ROLE, wsDir: () => ws, spaceDir: () => path.join(ws, 'her-space'),
    tastes: () => [], goals: () => null,
    stage: { start () {}, done () {}, scene () {}, thinking () {}, line () {}, appendText () {}, fileView () {} },
    llm: { chatStreamWriting: async () => { calls.model++; return { content: 'x' } }, chatOnce: async () => { calls.model++; return { content: '' } }, chatStreamAuto: async () => { calls.model++; return { content: '' } } },
    llmCfg: () => null, say: async () => null, sleep: async () => { clock += 1000 }, userBusy: () => false, workGate: () => ({ ok: true }),
    fetchImpl: async () => { calls.fetch++; throw Error('network-forbidden') },
    spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) },
    noteActivityOutcome: (proj) => {
      calls.outcomes.push(proj && proj.status)
      if (proj && (proj.status === 'done' || proj.status === 'abandoned')) calls.cleared += returns.clearTrouble(proj, { now: clock })
    }
  })
  await runner.runSession()
  assert.ok(calls.outcomes.includes('abandoned'), '既有放弃分支回调宿主')
  assert.equal(calls.cleared, 1, '明确放下后收起当日候选')
  assert.equal(calls.model + calls.fetch, 0)
  assert.equal(expression.due({ dir: ws, now: clock, kinds: ['activity-trouble'] }).length, 0)
  assert.equal(expression.pendingBlock({ dir: ws, now: clock }), '')
  const row = expression.list({ dir: ws }).find(i => i.id === item.id)
  assert.equal(row.status, 'dropped')
})

test('H1.6-trouble 接线: expression 候选种类与文案、activityReturn owner、stageRunner 失败/放弃回调、index 宿主维护', () => {
  const expSrc = fs.readFileSync(path.join(APP, 'src/main/companion/expression.js'), 'utf8')
  assert.match(expSrc, /'activity-trouble': \{ label: '刚才有件事没做成', intent: 'share', ttlMs: 45 \* 60e3, priority: 2, maxPerDay: 1 \}/)
  assert.match(expSrc, /\['activity-done', 'activity-trouble', 'unanswered', 'leave'\]/)
  assert.match(expSrc, /if \(c\.kind === 'activity-trouble'\) \{/)
  assert.match(expSrc, /也别把这次说成做成了/)
  const retSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activityReturn.js'), 'utf8')
  assert.match(retSrc, /const TROUBLE_TTL=45\*60\*1000/)
  assert.match(retSrc, /function troubleId\(roleId,at\)\{return 'trouble:'\+String\(roleId\)\+':'\+localDay\(at\)\}/)
  assert.match(retSrc, /function raiseTrouble\(proj,\{now=Date\.now\(\)\}=\{\}\)/)
  assert.match(retSrc, /if\(proj\.kind!=='write'\|\|proj\.status!=='paused'\|\|proj\.goal\?\.type==='project'\)return null/)
  assert.match(retSrc, /if\(!fb\.RETRYABLE_FAILURES\.has\(why\)\)return null/)
  assert.match(retSrc, /activity\.FAILURE_WHY_LABEL\[why\]/)
  assert.ok(!/proj\.progress/.test(retSrc), '候选不读取旧 progress 正文')
  assert.match(retSrc, /function clearTrouble\(proj,\{now=Date\.now\(\)\}=\{\}\)/)
  assert.match(retSrc, /status:'dropped',why:'activity-resolved'/)
  assert.ok(retSrc.includes('TTL,raiseTrouble,clearTrouble'))
  const runSrc = fs.readFileSync(path.join(APP, 'src/main/companion/stageRunner.js'), 'utf8')
  assert.match(runSrc, /if \(typeof deps\.noteActivityOutcome === 'function'\) deps\.noteActivityOutcome\(left\)/)
  assert.match(runSrc, /const failedProj = act\.finish\(ctx\.aid, \{/)
  assert.match(runSrc, /if \(failedProj && typeof deps\.noteActivityOutcome === 'function'\) deps\.noteActivityOutcome\(failedProj\)/)
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const fn = host.slice(host.indexOf('function noteStageOutcome (proj)'), host.indexOf('/** 活动收尾 → 候选'))
  assert.match(fn, /if \(proj\.status === 'paused'\) return r\.raiseTrouble\(proj\)/)
  assert.match(fn, /if \(proj\.status === 'done' \|\| proj\.status === 'abandoned'\) r\.clearTrouble\(proj\)/)
  assert.ok(!/poke/.test(fn), '困难候选不主动催促开口')
  assert.match(host, /require\('\.\/activityReturn'\)\.clearTrouble\(proj\)/)
  assert.match(host, /noteActivityOutcome: \(proj\) => \{ try \{ noteStageOutcome\(proj\) \} catch \{ \} \}/)
})
