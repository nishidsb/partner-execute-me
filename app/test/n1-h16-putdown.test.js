'use strict'
/**
 * H1.6-putdown regression.
 * 她按 H1.6-giveup 主动放下那份连续没写成的普通手记后，即使 current 已被轻歇或别的
 * 活动占用，只要 12 小时内主人主动问起且话题相关，仍能从既有账本只读记起：
 * 连着几场没写成、后来先放下了；写下的还在原处，今天不硬写，不代表写完了。
 * 其它放下原因/完成/暂停/项目稿/新写作收尾/过期/回拨/坏账本/错角色均不回忆；
 * 无关话题与明确放下/换台仍被原相关门挡住；不写盘、不恢复选场、不调用模型/网络。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const activity = require('../src/main/companion/activity')
const feedback = require('../src/main/companion/attemptFeedback')
const subject = require('../src/main/companion/subject')
const focus = require('../src/shared/conversationFocus.cjs')

const T = Date.parse('2026-12-19T19:10:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-putdown-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function beginWrite (ws, now = T, goal = { type: 'work-unit' }) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal })
  activity.step(p.activityId, { dir: ws, now: now + 1000, text: '小时候的蝉声写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  return p.activityId
}
function failWrite (ws, id, why, at) {
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  const r = activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在' })
  assert.ok(r && r.status === 'paused' && r.pauseWhy === why)
  return r
}
function giveUp (t, goal) {
  const ws = workspace(t)
  const id = beginWrite(ws, T, goal)
  const thirdAt = T + 3600e3
  failWrite(ws, id, 'gen-failed', thirdAt)
  failWrite(ws, id, 'empty-output', thirdAt + 1000)
  const abandonAt = thirdAt + 2000
  const r = activity.finish(id, { dir: ws, status: 'abandoned', why: 'repeated-failures', text: feedback.ABANDON_LABEL, now: abandonAt })
  assert.ok(r && r.status === 'abandoned' && r.abandonWhy === 'repeated-failures')
  return { ws, id, abandonAt }
}

test('H1.6-putdown: 放下后 12 小时内可从既有账本找回同一稿；过期/回拨/坏账本/轮转边界，且只读不写盘', (t) => {
  const { ws, id, abandonAt } = giveUp(t)
  assert.equal(feedback.PUTDOWN_TTL_MS, 12 * 60 * 60 * 1000)
  const curRaw = fs.readFileSync(activity.currentFile(ws), 'utf8')
  const ledRaw = fs.readFileSync(activity.ledgerFile(ws), 'utf8')
  const pd = feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt + 60e3 })
  assert.ok(pd, '找到刚放下的稿')
  assert.equal(pd.activityId, id)
  assert.equal(pd.kind, 'write')
  assert.equal(pd.status, 'abandoned')
  assert.equal(pd.abandonWhy, 'repeated-failures')
  assert.equal(pd.roleId, ROLE)
  assert.equal(pd.workspace, ws)
  assert.equal(pd.updatedAt, abandonAt)
  const block = activity.putDownBlock(pd, { now: abandonAt + 60e3 })
  assert.match(block, /连着几场都没写成/)
  assert.match(block, /先放下/)
  assert.match(block, /写下的还在原处/)
  assert.match(block, /今天不硬写/)
  assert.match(block, /不代表写完了/)
  assert.ok(!/小时候|蝉声|第二段/.test(block), '不泄漏旧进度正文')
  assert.ok(!/这次成功|写完了新|做完了/.test(block))
  // 只读：putDownOf/putDownBlock 前后 current.json 与 ledger.jsonl 逐字节不变
  assert.equal(fs.readFileSync(activity.currentFile(ws), 'utf8'), curRaw)
  assert.equal(fs.readFileSync(activity.ledgerFile(ws), 'utf8'), ledRaw)
  // 放下后原尝试反馈仍是 neutral（不再 hold/due/abandon，不自动重试）
  const fb = feedback.build({ wsDir: ws, now: abandonAt + 60e3 })
  assert.equal(fb.hold, false)
  assert.equal(fb.due, false)
  assert.equal(fb.abandon, false)
  assert.equal(fb.streak, 0)
  // 时效边界：恰好 12 小时仍可回忆，多 1ms 不再补演
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt + feedback.PUTDOWN_TTL_MS })?.activityId, id)
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt + feedback.PUTDOWN_TTL_MS + 1 }), null)
  assert.equal(activity.putDownBlock(pd, { now: abandonAt + activity.STALE_MS + 1 }), '')
  // 时钟回拨不猜
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt - 1 }), null)
  // 身份/工作区不符不回忆
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: 'role-b', now: abandonAt + 60e3 }), null)
  const other = workspace(t)
  assert.equal(feedback.putDownOf({ wsDir: other, roleId: ROLE, now: abandonAt + 60e3 }), null)
  // 账本轮转归档后仍能找回同一放下行
  const folder = path.dirname(activity.ledgerFile(ws))
  fs.renameSync(activity.ledgerFile(ws), path.join(folder, 'ledger.old-2026-12-19.jsonl'))
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt + 120e3 })?.activityId, id)
  // 坏账本行 → 保守当作无证据，不猜
  fs.appendFileSync(path.join(folder, 'ledger.old-2026-12-19.jsonl'), '{broken\n', 'utf8')
  assert.equal(feedback.putDownOf({ wsDir: ws, roleId: ROLE, now: abandonAt + 120e3 }), null)
  assert.equal(activity.putDownBlock(pd, { now: abandonAt + 120e3 }).length > 0, true, '独立投影仍对有效输入成立')
})

test('H1.6-putdown 立即状态与配对反例: 放下当时 blockOf 附同一句；其它原因/完成/暂停/项目稿/新写作收尾不产生回忆', (t) => {
  const { ws, id, abandonAt } = giveUp(t)
  const cur = activity.current(ws)
  assert.equal(cur.activityId, id)
  assert.equal(cur.status, 'abandoned')
  const block = activity.blockOf(cur, { now: abandonAt + 1000 })
  assert.match(block, /数字手记活动已放下/)
  assert.match(block, /连着几场都没写成/)
  assert.match(block, /先放下/)
  assert.match(block, /不代表写完了/)
  assert.ok(!/这次没写成：/.test(block), '放下后不再用暂停失败的口吻')
  assert.ok(!/小时候|蝉声/.test(block), '不把旧进度正文塞进投影')
  // 其它放下原因：不套用连续失败措辞
  for (const why of ['user-changed-mind', 'stale', 'interest-changed', 'replaced', 'given-up']) {
    const w = workspace(t)
    const i = beginWrite(w)
    const r = activity.finish(i, { dir: w, status: 'abandoned', why, now: T + 3600e3 })
    assert.ok(r && r.abandonWhy === why)
    const b = activity.blockOf(r, { now: T + 3600e3 + 1000 })
    assert.ok(!/连着几场都没写成/.test(b), 'other abandon reason must not claim repeated failures: ' + why)
    assert.equal(feedback.putDownOf({ wsDir: w, roleId: ROLE, now: T + 3600e3 + 1000 }), null, why)
  }
  // 完成 / 暂停：不是放下
  const wDone = workspace(t)
  const iDone = beginWrite(wDone)
  const done = activity.finish(iDone, { dir: wDone, status: 'done', now: T + 3600e3 })
  assert.ok(done && done.status === 'done')
  assert.ok(!/连着几场都没写成/.test(activity.blockOf(done, { now: T + 3600e3 + 1000 })))
  assert.equal(feedback.putDownOf({ wsDir: wDone, roleId: ROLE, now: T + 3600e3 + 1000 }), null)
  const wHeld = workspace(t)
  const iHeld = beginWrite(wHeld)
  failWrite(wHeld, iHeld, 'gen-failed', T + 3600e3)
  assert.equal(feedback.putDownOf({ wsDir: wHeld, roleId: ROLE, now: T + 3600e3 + 1000 }), null)
  // 项目稿即使带同名放弃原因也不进入普通手记的放下回忆
  const wProj = workspace(t)
  const iProj = beginWrite(wProj, T, { type: 'project', projectId: 'p1' })
  const projLeft = activity.finish(iProj, { dir: wProj, status: 'abandoned', why: 'repeated-failures', now: T + 3600e3, text: '项目先放下' })
  assert.ok(projLeft && projLeft.abandonWhy === 'repeated-failures')
  assert.equal(feedback.putDownOf({ wsDir: wProj, roleId: ROLE, now: T + 3600e3 + 1000 }), null)
  assert.ok(!/连着几场都没写成/.test(activity.blockOf(projLeft, { now: T + 3600e3 + 1000 })))
  assert.equal(activity.putDownBlock({ ...projLeft, goal: { type: 'project' } }, { now: T + 3600e3 + 1000 }), '')
  // 之后新写另一份稿（哪怕只是暂停/完成），最近写作收尾不再是被放下的那份 → 旧回忆让位
  const wNew = workspace(t)
  const firstId = beginWrite(wNew)
  const abandonAt2 = T + 3600e3
  activity.finish(firstId, { dir: wNew, status: 'abandoned', why: 'repeated-failures', text: feedback.ABANDON_LABEL, now: abandonAt2 })
  assert.equal(feedback.putDownOf({ wsDir: wNew, roleId: ROLE, now: abandonAt2 + 1000 })?.activityId, firstId)
  const secondId = beginWrite(wNew, abandonAt2 + 2000)
  assert.notEqual(secondId, firstId)
  failWrite(wNew, secondId, 'gen-failed', abandonAt2 + 10e3)
  assert.equal(feedback.putDownOf({ wsDir: wNew, roleId: ROLE, now: abandonAt2 + 11e3 }), null, '新的写作收尾覆盖旧放下')
  // 坏/缺输入不猜
  assert.equal(activity.putDownBlock(null), '')
  assert.equal(activity.putDownBlock({}), '')
  assert.equal(activity.putDownBlock({ activityId: 'x', kind: 'write', status: 'abandoned', abandonWhy: 'stale', updatedAt: abandonAt }, { now: abandonAt + 1 }), '')
  assert.equal(activity.putDownBlock({ activityId: 'x', kind: 'write', status: 'abandoned', abandonWhy: 'repeated-failures' }, { now: abandonAt + 1 }), '')
  assert.equal(feedback.putDownOf({}), null)
})

test('H1.6-putdown: 轻歇/别的活动占住 current 后仍记得那份放下的稿子，相关门用同一放下锚点', (t) => {
  const { ws, id, abandonAt } = giveUp(t)
  // 既有 H1.6-giveup 路径：放下后先做一场零模型轻歇（daze done 占住 current，且没有 deferredWriteId）
  const daze = activity.begin({ dir: ws, kind: 'daze', roleId: ROLE, now: abandonAt + 60e3, reason: '先歇一会儿', goal: { type: 'activity' } })
  activity.finish(daze.activityId, { dir: ws, status: 'done', now: abandonAt + 61e3, text: '发了会儿呆' })
  const cur = activity.current(ws)
  assert.equal(cur.kind, 'daze')
  assert.equal(cur.status, 'done')
  assert.equal(activity.deferredWrite(ws, ROLE, false, abandonAt + 62e3), null)
  assert.ok(!/连着几场都没写成/.test(activity.blockOf(cur, { now: abandonAt + 62e3 })), '当前 daze 投影本身不带旧稿回忆')
  const now = abandonAt + 62e3
  const pd = feedback.putDownOf({ wsDir: ws, roleId: ROLE, now })
  assert.ok(pd && pd.activityId === id)
  const recall = activity.putDownBlock(pd, { now })
  assert.match(recall, /连着几场都没写成/)
  assert.match(recall, /先放下/)
  // 被问起稿子：旧 current（daze done）会被写作门挡住；放下锚点放行通用问法与话题相关门
  const question = '稿子写得怎么样？'
  const mode = focus.intent(question)
  assert.equal(focus.canDiscuss(mode, question, cur), false)
  assert.equal(focus.canDiscuss(mode, question, pd), true)
  assert.equal(subject.relates(question, subject.snapshot({ project: null, now })), true)
  // 无关话题不硬塞；明确放下/换台、他人作品、长文本仍被原门挡住
  assert.equal(subject.relates('午饭吃什么？', subject.snapshot({ project: null, now })), false)
  for (const text of ['先不聊稿子了', '说回刚才那件事', '我同事的稿子写得怎么样？']) {
    assert.ok(!(focus.canDiscuss(focus.intent(text), text, pd) && subject.relates(text, subject.snapshot({ project: null, now }))), 'gate must close: ' + text)
  }
  assert.equal(focus.canDiscuss(focus.intent('x'.repeat(300) + '稿子'), 'x'.repeat(300) + '稿子', pd), false)
  // 回忆本身不改变选场/反馈：放下后依然 neutral，deferredWrite 仍为 null
  const fb = feedback.build({ wsDir: ws, now })
  assert.equal(fb.hold, false)
  assert.equal(fb.due, false)
  assert.equal(fb.abandon, false)
})

test('H1.6-putdown 接线: putDownOf/putDownBlock/PUT_DOWN_LINE 与 preoccBlock 只读回忆分支', () => {
  const fbSrc = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.match(fbSrc, /const PUTDOWN_TTL_MS = 12 \* 60 \* 60 \* 1000/)
  assert.match(fbSrc, /function collectFinishRows \(wsDir, activityId\)/)
  assert.match(fbSrc, /function putDownOf \(\{ wsDir, roleId, now \} = \{\}\)/)
  assert.match(fbSrc, /if \(!lastWrite \|\| lastWrite\.status !== 'abandoned' \|\| lastWrite\.abandonWhy !== 'repeated-failures'\) return null/)
  assert.match(fbSrc, /if \(lastWrite\.goal\?\.type === 'project'\) return null/)
  assert.match(fbSrc, /DUE_NOTES, finishRows, streakOf, build, putDownOf/)
  const actSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activity.js'), 'utf8')
  assert.match(actSrc, /const PUT_DOWN_LINE = '那份稿子连着几场都没写成，后来就先放下了；写下的还在原处，今天不硬写，这不代表写完了'/)
  assert.match(actSrc, /const putDownLine = proj\.status === 'abandoned' && proj\.kind === 'write' && proj\.goal\?\.type !== 'project' && proj\.abandonWhy === 'repeated-failures' \? PUT_DOWN_LINE : ''/)
  assert.match(actSrc, /function putDownBlock \(pd, o\)/)
  assert.ok(actSrc.includes('PUT_DOWN_LINE, putDownBlock, setWsDir'))
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const pre = host.slice(host.indexOf('function preoccBlock'), host.indexOf('function lifeBlocksNow'))
  assert.ok(pre.indexOf("if (mode === 'drop' || mode === 'return') return ''") > 0)
  // 原相关门与 share/focus 接线保持不动
  assert.match(pre, /topic\.canDiscuss\(mode, userText, anchor\)/)
  assert.match(pre, /activity\.blockOf\(anchor, \{ now: t, retryNote \}\)/)
  // 新回忆分支在原 if (related) 块之后，且排在 autonomy 兜底之前
  const afterRelated = pre.slice(pre.indexOf('activity.blockOf(anchor, { now: t, retryNote })'))
  const gate = afterRelated.indexOf('if (!actBlock && direct && (!p || (p.status !== \'running\' && p.kind !== \'write\')) && (!anchor || anchor.kind !== \'write\'))')
  assert.ok(gate >= 0, '只有在直接对话、原投影为空、current 非运行且非写作时才回忆')
  assert.ok(afterRelated.indexOf("require('./attemptFeedback').putDownOf({ wsDir: curWsDir, roleId: curRoleId(), now: t })") > gate)
  assert.ok(afterRelated.indexOf('topic.canDiscuss(mode, userText, pd)') > gate)
  assert.ok(afterRelated.indexOf('subjectMod.relates(userText, subjectMod.snapshot({ project: ap2, now: t }))') > gate)
  assert.ok(afterRelated.indexOf('actBlock = activity.putDownBlock(pd, { now: t })') > gate)
  assert.ok(afterRelated.indexOf("if (!actBlock) {") > afterRelated.indexOf('actBlock = activity.putDownBlock(pd, { now: t })'), '回忆分支在 autonomy 兜底之前')
})

test('H1.6-putdown stageRunner 真路径: 放弃并轻歇一场后仍能从账本记起那份放下的稿子，0 模型/0 网络不变', async (t) => {
  const stageRunner = require('../src/main/companion/stageRunner')
  const ws = workspace(t)
  const id = beginWrite(ws)
  let at = T + 3600e3
  const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
  let lastFailAt = 0
  for (let i = 0; i < 5; i++) {
    lastFailAt = at
    failWrite(ws, id, i % 2 ? 'empty-output' : 'gen-failed', at)
    at += (spans[i] || feedback.SHELVE_MS) + 1000
  }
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
  assert.equal(calls.model, 0)
  assert.equal(calls.fetch, 0)
  assert.ok(calls.scene > 0)
  const cur = activity.current(ws)
  assert.equal(cur.kind, 'daze')
  assert.equal(cur.status, 'done')
  assert.equal(activity.deferredWrite(ws, ROLE, false, lastFailAt + 30 * 60e3), null)
  const now = lastFailAt + 30 * 60e3
  const pd = feedback.putDownOf({ wsDir: ws, roleId: ROLE, now })
  assert.ok(pd, '真实 runSession 的放弃行仍在账本里可回忆')
  assert.equal(pd.activityId, id)
  assert.equal(pd.at, lastFailAt + 60e3)
  const recall = activity.putDownBlock(pd, { now })
  assert.match(recall, /连着几场都没写成/)
  assert.match(recall, /先放下/)
  assert.match(recall, /不代表写完了/)
  assert.ok(!/小时候|蝉声/.test(recall))
  // 系统本身仍按 H1.6-giveup 收尾：原 abandoned 稿保留进度与放下理由，反馈 neutral，不再等待/重试
  const rows = activity.recent({ dir: ws, limit: 80 })
  const abandoned = rows.filter(r => r && r.op === 'finish' && r.activityId === id && r.status === 'abandoned' && r.abandonWhy === 'repeated-failures')
  assert.equal(abandoned.length, 1)
  assert.match(String(abandoned[0].progress && abandoned[0].progress.text), /第二段/)
  const fb = feedback.build({ wsDir: ws, now })
  assert.equal(fb.hold, false)
  assert.equal(fb.due, false)
  assert.equal(fb.abandon, false)
})
