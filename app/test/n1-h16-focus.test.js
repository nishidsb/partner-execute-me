'use strict'
/**
 * H1.6-focus regression（H1.6-light 与 H1.6-share 的衔接）.
 * 第二败后的轻歇 daze 会临时成为 activity.current；暂停的失败稿由既有 deferredWriteId 指针挂住。
 * 主人问起稿子时，必须经 activity.deferredWrite 找回同一份 paused 写作作为话题相关判断与
 * 生活投影的锚点：否则旧 current.kind==='daze' 会被写作门挡掉，像忘了自己刚才没写成。
 * 无关话题仍被原相关门挡住；错误角色/工作区找不回；deferredWrite(restore=false) 只读不写。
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

const T = Date.parse('2026-12-19T15:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-focus-'))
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
/** 复现 H1.6-light：第二败后真的做了一场 daze（begin 带 deferWrite → finish done），当前投影变成 daze done。 */
function afterLightDaze (t) {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const f1 = T + 3600e3
  failWrite(ws, id, 'gen-failed', f1)
  const f2 = f1 + feedback.RETRY_WAIT_MS + 1000
  failWrite(ws, id, 'empty-output', f2)
  const daze = activity.begin({ dir: ws, kind: 'daze', roleId: ROLE, now: f2 + 120e3, deferWrite: true, reason: '连着两场没写成，先歇口气', goal: { type: 'activity' } })
  assert.equal(daze.deferredWriteId, id, 'daze 沿既有指针挂住暂停稿')
  activity.finish(daze.activityId, { dir: ws, status: 'done', now: f2 + 121e3, text: '发了会儿呆' })
  const cur = activity.current(ws)
  assert.equal(cur.kind, 'daze')
  assert.equal(cur.status, 'done')
  assert.equal(cur.deferredWriteId, id)
  return { ws, id, cur, f2, now: f2 + 122e3 }
}

test('H1.6-focus: 轻歇后 current 是 daze done，既有 deferredWrite 仍能找回原暂停稿，且只读不写', (t) => {
  const { ws, id, now } = afterLightDaze(t)
  const curRaw = fs.readFileSync(activity.currentFile(ws), 'utf8')
  const ledRaw = fs.readFileSync(activity.ledgerFile(ws), 'utf8')
  const behind = activity.deferredWrite(ws, ROLE, false, now)
  assert.ok(behind, '原 owner 指针可找回暂停稿')
  assert.equal(behind.activityId, id)
  assert.equal(behind.kind, 'write')
  assert.equal(behind.status, 'paused')
  assert.equal(behind.pauseWhy, 'empty-output')
  assert.equal(behind.roleId, ROLE)
  assert.match(behind.progress.text, /写到第二段/)
  assert.equal(fs.readFileSync(activity.currentFile(ws), 'utf8'), curRaw, 'deferredWrite(restore=false) 不改 current')
  assert.equal(fs.readFileSync(activity.ledgerFile(ws), 'utf8'), ledRaw, 'deferredWrite(restore=false) 不写账本')
  // 错误角色/其它工作区找不回同一份稿（隔离）
  assert.equal(activity.deferredWrite(ws, 'role-b', false, now), null)
  const other = workspace(t)
  assert.equal(activity.deferredWrite(other, ROLE, false, now), null)
})

test('H1.6-focus: 轻歇后若只用 current 会把「问稿子」判成不相关；用 deferredWrite 找回的暂停稿作锚点才能如实给出困难与等待', (t) => {
  const { ws, id, cur, now } = afterLightDaze(t)
  const question = '稿子写得怎么样？'
  // 旧 current（daze done）会被写作门的 kind 检查挡住——这正是要修的缺口
  assert.equal(focus.canDiscuss(focus.intent(question), question, cur), false)
  // 原指针找回的 paused 写作：写作门放行，通用问法命中；仅此还不够，还要 topic 相关门放行
  const behind = activity.deferredWrite(ws, ROLE, false, now)
  assert.equal(focus.canDiscuss(focus.intent(question), question, behind), true)
  assert.equal(subject.relates(question, subject.snapshot({ project: null, now })), true, '通用问法（稿子）开门')
  // 无关话题即使在暂停稿锚点下也不命中——不会把困难硬塞进聊午饭
  assert.equal(subject.relates('午饭吃什么？', subject.snapshot({ project: null, now })), false)
  // 等待说法来自真实失败反馈：必须把找回的暂停稿作为 current 交给 attemptFeedback，否则它只看到 daze done 而 hold=false
  const blind = feedback.build({ wsDir: ws, now })
  assert.equal(blind.hold, false, '不传找回的稿子时只看 current=daze 会丢失余温')
  const fb = feedback.build({ wsDir: ws, now, current: behind })
  assert.equal(fb.hold, true)
  assert.equal(fb.mode, 'wait')
  assert.equal(fb.why, 'write-backoff-wait')
  assert.equal(fb.activityId, id)
  assert.match(fb.label, /两场没写成|歇口气/)
  // 锚点 + 原等待说法 → 生活投影如实说出困难，且不冒充新内容
  const block = activity.blockOf(behind, { now, retryNote: fb.label })
  assert.match(block, /这次没写成/)
  assert.match(block, /写出来的内容是空的/)
  assert.match(block, /这不代表这次写出了新内容/)
  assert.ok(block.includes(fb.label))
  assert.ok(!/这次成功|写完了新/.test(block))
})

test('H1.6-focus: 重新开始写或到点恢复后以进行中的 write 为准；完成/过期后不再带困难', (t) => {
  const { ws, id, f2 } = afterLightDaze(t)
  const behind = activity.deferredWrite(ws, ROLE, false, f2 + 122e3)
  const fb = feedback.build({ wsDir: ws, now: f2 + 122e3, current: behind })
  assert.equal(fb.hold, true)
  // 到点后若恢复同一稿为 running：先由既有 deferredWrite(restore=true) 把暂停稿放回 current，
  // 再走原 resume；此时 current 本身就是 running write，不再走 deferred 分支（由 index 源断言）
  const restored = activity.deferredWrite(ws, ROLE, true, fb.retryAt)
  assert.ok(restored && restored.activityId === id && restored.status === 'paused')
  activity.resume(id, { dir: ws, now: fb.retryAt + 10 })
  const running = activity.current(ws)
  assert.equal(running.activityId, id)
  assert.equal(running.status, 'running')
  assert.equal(running.kind, 'write')
  // 成功/真实进展收尾后：困难行消失，过期不补演
  const done = activity.finish(id, { dir: ws, status: 'interrupted', why: 'interrupted', now: fb.retryAt + 5000, text: '这次真写下了新的一段' })
  const after = activity.blockOf(done, { now: fb.retryAt + 6000 })
  assert.ok(!/这次没写成/.test(after))
  assert.equal(activity.blockOf(done, { now: fb.retryAt + 6000 + activity.STALE_MS + 1 }), '')
})

test('H1.6-focus 接线: preoccBlock 只在 current 非 running/非 paused 写时经 deferredWrite 找回锚点，相关门与等待说法都用同一锚点', () => {
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const pre = host.slice(host.indexOf('function preoccBlock'), host.indexOf('function lifeBlocksNow'))
  assert.ok(pre.indexOf("if (mode === 'drop' || mode === 'return') return ''") > 0)
  // 找回条件：不在运行中才读 deferredWrite；且只在 behind 是 paused write、current 不是 paused 时用它作 anchor
  const behindAt = pre.indexOf('let behind = null')
  assert.ok(behindAt > 0)
  assert.match(pre, /if \(!p \|\| p\.status !== 'running'\) \{\s*try \{ behind = activity\.deferredWrite\(curWsDir, curRoleId\(\), false, t\) \} catch \{ \}\s*\}/)
  assert.match(pre, /const anchor = \(behind && behind\.status === 'paused' && behind\.kind === 'write' && \(!p \|\| p\.status !== 'paused'\)\) \? behind : p/)
  assert.ok(pre.indexOf('const anchor =') < pre.indexOf('topic.canDiscuss(mode, userText, anchor)'), '先选锚点再判相关门')
  assert.match(pre, /topic\.canDiscuss\(mode, userText, anchor\)/)
  assert.match(pre, /!anchor \|\| \(\(!anchor\.workspace \|\| anchor\.workspace === curWsDir\) && \(!anchor\.roleId \|\| anchor\.roleId === character\.get\(\)\?\.id\) && anchor\.updatedAt <= t\)/)
  assert.match(pre, /subjectMod\.relates\(userText, subjectMod\.snapshot\(\{ project: ap, now: t \}\)\)/)
  assert.match(pre, /attemptFeedback'\)\.build\(\{ wsDir: curWsDir, now: t, current: anchor \|\| undefined \}\)/)
  assert.match(pre, /if \(fb\.hold && anchor && fb\.activityId === anchor\.activityId\) retryNote = fb\.label/)
  assert.match(pre, /activity\.blockOf\(anchor, \{ now: t, retryNote \}\)/)
  // 运行时状态（running / skipNarration）仍以当前投影 p 为准，不被锚点混用
  assert.match(pre, /if \(p && p\.status === 'running'\) o\.running = true/)
  assert.match(pre, /if \(p && p\.status === 'done' && t - \(Number\(p\.updatedAt\) \|\| 0\) < 2 \* 3600 \* 1000\) o\.skipNarration = true/)
})
