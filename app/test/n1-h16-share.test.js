'use strict'
/**
 * H1.6-share regression.
 * 写作真的没写成后，失败只按「话题相关」的既有门如实进入生活投影：
 * blockOf 说明卡在哪（具体、本地可核对），保留上次真实保存的文件/进度，不把这次算成新内容；
 * 尝试反馈在等待时把「过会儿再试/先放一放」一并给出。成功/中断/其它收尾不伪装成失败，
 * 无关话题/放下/换台不会走到注入，过期不补演，非写作活动与坏投影不猜，只读不写盘。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const activity = require('../src/main/companion/activity')
const feedback = require('../src/main/companion/attemptFeedback')

const T = Date.parse('2026-12-19T12:00:00+08:00')
const ROLE = 'role-a'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-share-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function beginWrite (ws, now = T) {
  const p = activity.begin({ dir: ws, kind: 'write', roleId: ROLE, now, reason: '想写点东西', nextStep: '接着写', goal: { type: 'work-unit' } })
  activity.step(p.activityId, { dir: ws, now: now + 1000, text: '写到第二段，还没收尾', nextStep: '接着把第二段写完', depth: 'written' })
  return p.activityId
}
function pauseWrite (ws, id, why, at) {
  try { activity.resume(id, { dir: ws, now: at - 500 }) } catch { }
  return activity.finish(id, { dir: ws, status: 'paused', why, now: at, waitMs: 0, text: '这次没写进去' })
}

test('H1.6-share: 五种真实写作失败的收尾各自说出具体卡在哪，不冒充新进展也不抹掉旧进度', (t) => {
  const expected = {
    'gen-failed': /模型没有给出可用的结果/,
    'empty-output': /写出来的内容是空的/,
    'save-failed': /没能保存进文件/,
    'duplicate-output': /和之前重复了/,
    'phase-save-failed': /阶段的写作进展没保存成功/
  }
  for (const [why, re] of Object.entries(expected)) {
    const ws = workspace(t)
    const id = beginWrite(ws)
    // 上次真实保存下来的作品（不是这一场失败新写的）必须继续被承认
    const file = path.join(ws, '小屏幕手记.md')
    fs.writeFileSync(file, '# 手记\n\n上次真的写下来的一段。\n', 'utf8')
    const ref = activity.artifactSnapshot(file, ws)
    activity.step(id, { dir: ws, now: T + 1500, artifactRef: ref, depth: 'written' })
    const cur = pauseWrite(ws, id, why, T + 3600e3)
    assert.ok(cur && cur.status === 'paused')
    const block = activity.blockOf(cur, { now: T + 3600e3 + 1000 })
    assert.match(block, re, why + ' should expose a concrete reason')
    assert.match(block, /这次没写成/, why)
    assert.match(block, /不代表这次写出了新内容/, why)
    assert.match(block, /别把这次说成做完了/, why)
    assert.match(block, /小屏幕手记\.md/, '保留上次真实保存的文件信息')
    assert.match(block, /已保存/, '上次保存的成果仍在')
    assert.ok(!/这次(成功|写完了|写成了新)/.test(block))
  }
})

test('H1.6-share 配对反例: 中断/重启/放下/完成及非写作活动不伪装成失败，过期不补演', (t) => {
  for (const why of ['local-writing-paused', 'local-4b-writing-unavailable', 'user-present', 'stage-unavailable', 'user-talking', 'user-interrupt', 'human-return', 'game', 'role-switch', 'app-restart', 'interrupted', 'artifact-conflict', '']) {
    const ws = workspace(t)
    const id = beginWrite(ws)
    const cur = pauseWrite(ws, id, why, T + 3600e3)
    const block = activity.blockOf(cur, { now: T + 3600e3 + 1000 })
    assert.ok(block.length > 0, 'normal paused projection still exists')
    assert.ok(!/这次没写成/.test(block), 'non-failure pause must not claim failure: ' + JSON.stringify(why))
    assert.ok(!/卡在哪/.test(block))
    assert.ok(!/这不代表这次写出了新内容/.test(block))
  }
  // 成功/真实进展收尾：失败描述消失，回到原有完成/进展口径
  const ws = workspace(t)
  const id = beginWrite(ws)
  pauseWrite(ws, id, 'gen-failed', T + 3600e3)
  assert.match(activity.blockOf(activity.current(ws), { now: T + 3600e3 + 1000 }), /这次没写成/)
  activity.resume(id, { dir: ws, now: T + 4000e3 })
  const progressed = activity.finish(id, { dir: ws, status: 'interrupted', why: 'interrupted', now: T + 4000e3 + 5000, text: '这次真写下了新的一段' })
  const after = activity.blockOf(progressed, { now: T + 4000e3 + 6000 })
  assert.ok(!/这次没写成/.test(after), 'a later real progress clears the failure line')
  // 过期（> STALE_MS）不补演旧困难
  assert.equal(activity.blockOf(progressed, { now: T + 4000e3 + 6000 + activity.STALE_MS + 1 }), '')
  // 非写作活动即使 pauseWhy 同名也不套用写作失败措辞
  const w2 = workspace(t)
  const other = activity.begin({ dir: w2, kind: 'files', roleId: ROLE, now: T, reason: '翻翻', goal: { type: 'activity' } })
  const cur2 = activity.finish(other.activityId, { dir: w2, status: 'paused', why: 'save-failed', now: T + 3600e3 })
  const otherBlock = activity.blockOf(cur2, { now: T + 3600e3 + 1000 })
  assert.ok(!/这次没写成/.test(otherBlock) && !/没能保存进文件/.test(otherBlock))
  // 坏/缺投影不猜
  assert.equal(activity.blockOf(null), '')
  assert.equal(activity.blockOf({}), '')
})

test('H1.6-share: 等待中把 attemptFeedback 的下一步说法一并给出；无失败时不附带；颜色/角色文本不泄漏', (t) => {
  const ws = workspace(t)
  const id = beginWrite(ws)
  const failAt = T + 3600e3
  let cur = pauseWrite(ws, id, 'gen-failed', failAt)
  const fb = feedback.build({ wsDir: ws, now: failAt + 60e3 })
  assert.equal(fb.hold, true)
  const raw = { cur: fs.readFileSync(activity.currentFile(ws), 'utf8'), led: fs.readFileSync(activity.ledgerFile(ws), 'utf8') }
  const withNote = activity.blockOf(cur, { now: failAt + 60e3, retryNote: fb.label })
  assert.match(withNote, /这次没写成/)
  assert.ok(withNote.includes(fb.label), '等待说法来自真实失败反馈')
  assert.match(withNote, /再试|放一放/)
  assert.equal(fs.readFileSync(activity.currentFile(ws), 'utf8'), raw.cur, '投影只读')
  assert.equal(fs.readFileSync(activity.ledgerFile(ws), 'utf8'), raw.led, '投影只读')
  // 不提供 retryNote 时绝不凭空编等待计划
  const plain = activity.blockOf(cur, { now: failAt + 60e3 })
  assert.ok(!plain.includes(fb.label))
  assert.ok(!/再试|放一放/.test(plain))
  // 到点（不再 hold）的标签不被强行塞进失败块：调用方只在 fb.hold 时才传
  const later = feedback.build({ wsDir: ws, now: fb.retryAt })
  assert.equal(later.hold, false)
  const afterDue = activity.blockOf(cur, { now: fb.retryAt })
  assert.ok(!afterDue.includes(fb.label))
  // 非失败暂停即使调用方误传 retryNote 也不会出现失败/等待措辞
  const w2 = workspace(t)
  const i2 = beginWrite(w2)
  const paused2 = pauseWrite(w2, i2, 'user-talking', T + 3600e3)
  const benign = activity.blockOf(paused2, { now: T + 3600e3 + 1000, retryNote: '不该出现' })
  assert.ok(!/这次没写成/.test(benign) && !benign.includes('不该出现'))
})

test('H1.6-share 接线: 生活投影仍在既有话题相关门之后注入；drop/return 先返回空；等待说法仅由同 activityId 的 hold 提供', () => {
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const pre = host.slice(host.indexOf('function preoccBlock'), host.indexOf('function lifeBlocksNow'))
  assert.ok(pre.indexOf("if (mode === 'drop' || mode === 'return') return ''") > 0, 'drop/return still exits first')
  assert.match(pre, /topic\.canDiscuss\(mode, userText, anchor\)/)
  assert.match(pre, /subjectMod\.relates\(userText, subjectMod\.snapshot\(\{ project: ap, now: t \}\)\)/)
  const rel = pre.slice(pre.indexOf('if (related) {'))
  const gateAt = rel.indexOf('if (related) {')
  const buildAt = rel.indexOf("require('./attemptFeedback').build({ wsDir: curWsDir, now: t, current: anchor || undefined })")
  const callAt = rel.indexOf('activity.blockOf(anchor, { now: t, retryNote })')
  assert.ok(gateAt >= 0 && buildAt > gateAt && callAt > buildAt, 'only inside related gate')
  // H1.6-focus：锚点可能是经 deferredWrite 找回的暂停稿（轻歇后 current 是 daze），仍须同一 activityId 才取等待说法
  assert.match(rel, /if \(fb\.hold && anchor && fb\.activityId === anchor\.activityId\) retryNote = fb\.label/)
  // 无关用户文本（direct 且不相关）不会调用 blockOf：原有 assignment 已移入门内
  assert.ok(!/if \(related\) actBlock = activity\.blockOf\(p, \{ now: t \}\)/.test(pre))
  const actSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activity.js'), 'utf8')
  assert.match(actSrc, /FAILURE_WHY_LABEL/)
  assert.match(actSrc, /proj\.status === 'paused' && proj\.kind === 'write'/)
})
