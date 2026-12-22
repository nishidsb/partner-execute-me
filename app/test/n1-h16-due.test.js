'use strict'
/**
 * H1.6-due regression.
 * 等待窗到点后，attemptFeedback 只多给一个只读「due」状态与说法：
 * 可以让相关话题如实说「时间到了，可以再试一次；稿子还在原处」。
 * 不改任何选场/恢复/等待逻辑（hold 仍为 false，原 resume 照旧）；未到点、无失败、时钟回拨、
 * 成功/进展清零、账本损坏都不报 due；投影只读；非失败暂停不附 due 说法。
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

const T = Date.parse('2026-12-19T17:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-due-'))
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
  activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去（' + why + '），上次写好的还在' })
}

test('H1.6-due: 三档等待各自在到点后报 due 与对应说法；未到点/无失败/回拨/成功后均不报', (t) => {
  for (const [index, span, key, noteRe] of [[0, feedback.RETRY_WAIT_MS, 'wait', /可以再试一次|稿子还在原处/], [1, feedback.LIGHT_BACKOFF_MS, 'light', /可以再回去试一次|稿子还在原处/], [2, feedback.SHELVE_MS, 'shelve', /可以再试一次|写下的还在原处/], [3, feedback.SHELVE_MS, 'shelve', /可以再试一次|写下的还在/]]) {
    const ws = workspace(t)
    const id = beginWrite(ws)
    let at = T + 3600e3
    const spans = [feedback.RETRY_WAIT_MS, feedback.LIGHT_BACKOFF_MS, feedback.SHELVE_MS, feedback.SHELVE_MS]
    for (let i = 0; i <= index; i++) { failWrite(ws, id, i % 2 ? 'empty-output' : 'gen-failed', at); if (i < index) at += spans[i] + 1000 }
    const failAt = at
    const before = feedback.build({ wsDir: ws, now: failAt + span - 1 })
    assert.equal(before.hold, true, key + ' before due still holds')
    assert.equal(before.due, false)
    assert.equal(before.dueNote, '')
    const dueAt = feedback.build({ wsDir: ws, now: failAt + span })
    assert.equal(dueAt.hold, false, key + ' at retryAt releases the hold')
    assert.equal(dueAt.due, true, key + ' reports due')
    assert.equal(dueAt.retryAt, failAt + span)
    assert.equal(dueAt.activityId, id)
    assert.equal(dueAt.dueNote, feedback.DUE_NOTES[key])
    assert.match(dueAt.dueNote, noteRe)
    assert.match(dueAt.dueNote, /稿子还在原处|写下的还在原处/)
    assert.equal(feedback.build({ wsDir: ws, now: failAt + span + 60000 }).due, true, 'due stays until next real attempt')
    // 只读：due 查询不改 current/ledger
    const curRaw = fs.readFileSync(activity.currentFile(ws), 'utf8')
    const ledRaw = fs.readFileSync(activity.ledgerFile(ws), 'utf8')
    feedback.build({ wsDir: ws, now: failAt + span + 1000 })
    assert.equal(fs.readFileSync(activity.currentFile(ws), 'utf8'), curRaw)
    assert.equal(fs.readFileSync(activity.ledgerFile(ws), 'utf8'), ledRaw)
    // 时钟回拨：不报 due
    const back = feedback.build({ wsDir: ws, now: failAt - 1000 })
    assert.equal(back.hold, false)
    assert.equal(back.due, false)
    assert.equal(back.dueNote, '')
  }
  // 无失败/正常进展：due 永不出现
  const ws2 = workspace(t)
  const id2 = beginWrite(ws2)
  assert.equal(feedback.build({ wsDir: ws2, now: T + 5000 }).due, false)
  activity.finish(id2, { dir: ws2, status: 'paused', why: 'interrupted', now: T + 6000, text: '真实进展' })
  const done = feedback.build({ wsDir: ws2, now: T + 7000 })
  assert.equal(done.due, false)
  assert.equal(done.dueNote, '')
  // 失败后真正成功/进展收尾：due 清零（不再说可以再试同一份）
  const ws3 = workspace(t)
  const id3 = beginWrite(ws3)
  failWrite(ws3, id3, 'gen-failed', T + 3600e3)
  assert.equal(feedback.build({ wsDir: ws3, now: T + 3600e3 + feedback.RETRY_WAIT_MS }).due, true)
  activity.resume(id3, { dir: ws3, now: T + 3600e3 + feedback.RETRY_WAIT_MS + 10 })
  activity.finish(id3, { dir: ws3, status: 'paused', why: 'interrupted', now: T + 3600e3 + feedback.RETRY_WAIT_MS + 1000, text: '这次真写出了新的一段' })
  const after = feedback.build({ wsDir: ws3, now: T + 3600e3 + feedback.RETRY_WAIT_MS + 2000 })
  assert.equal(after.due, false)
  assert.equal(after.dueNote, '')
})

test('H1.6-due: 生活投影只在失败场附上到点说法；不传不编；到点说法与等待期说法不同；选场仍走原 resume', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  failWrite(ws, id, 'save-failed', failAt)
  const cur = activity.current(ws)
  const hold = feedback.build({ wsDir: ws, now: failAt + 60000 })
  const due = feedback.build({ wsDir: ws, now: failAt + feedback.RETRY_WAIT_MS })
  assert.equal(hold.hold, true)
  assert.equal(due.due, true)
  assert.notEqual(hold.label, due.dueNote)
  const waitingBlock = activity.blockOf(cur, { now: failAt + 60000, retryNote: hold.label })
  assert.ok(waitingBlock.includes(hold.label))
  assert.match(waitingBlock, /过会儿再试|歇口气|先放一放/)
  const dueBlock = activity.blockOf(cur, { now: failAt + feedback.RETRY_WAIT_MS, retryNote: due.dueNote })
  assert.match(dueBlock, /这次没写成：这一次没能保存进文件/)
  assert.match(dueBlock, /这不代表这次写出了新内容/)
  assert.ok(dueBlock.includes(due.dueNote))
  assert.match(dueBlock, /可以再试一次|可以再回去试一次/)
  assert.ok(!dueBlock.includes(hold.label), '到点不再说还在等/放缓')
  const plain = activity.blockOf(cur, { now: failAt + feedback.RETRY_WAIT_MS })
  assert.ok(!/可以再试一次|可以再回去试一次|过会儿再试/.test(plain), '不传 dueNote 不编下一步说法')
  // 非失败暂停：即使误传 dueNote 也不出现失败/到点措辞
  const w2 = workspace(t)
  const i2 = beginWrite(w2)
  activity.finish(i2, { dir: w2, status: 'paused', why: 'user-talking', now: T + 3600e3 })
  const benign = activity.blockOf(activity.current(w2), { now: T + 3600e3 + 1000, retryNote: due.dueNote })
  assert.ok(!/这次没写成/.test(benign) && !benign.includes(due.dueNote))
  // 不改选择逻辑：due 的 hold=false，原 resume 照常接回同一稿
  const plan = activityPick.pick({ now: failAt + feedback.RETRY_WAIT_MS, isNight: false, gaming: false, writeAvailable: true, current: cur, history: [], lastKinds: [], tastes: [], rand: () => 0.99, attempt: due })
  assert.equal(plan.why, 'resume')
  assert.equal(plan.kind, 'write')
  assert.equal(plan.resumeFrom.activityId, id)
})

test('H1.6-due 接线: index 在 hold 时给等待 label、到点 due 时给 dueNote，均须同锚点同 activityId；无新增写/请求', () => {
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const pre = host.slice(host.indexOf('function preoccBlock'), host.indexOf('function lifeBlocksNow'))
  assert.match(pre, /if \(fb\.hold && anchor && fb\.activityId === anchor\.activityId\) retryNote = fb\.label\s*else if \(fb\.due && anchor && fb\.activityId === anchor\.activityId\) retryNote = fb\.dueNote/)
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/attemptFeedback.js'), 'utf8')
  assert.match(src, /due: false, dueNote: ''/)
  assert.match(src, /due: true, dueNote: DUE_NOTES\[mode\]/)
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const code = stripComments(src)
  assert.ok(!/chatStream|chatOnce|fetch\(|synthesize|setInterval|setTimeout|writeFileSync|appendFileSync/.test(code), 'attemptFeedback still read-only, no model/network/timer/write')
})
