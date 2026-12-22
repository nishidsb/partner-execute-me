'use strict'
/**
 * H1.6-read regression.
 * 第二种真实活动（材料阅读，结果结构 readChars/sourceSha256 或 blocked attempts/retryAt）
 * 的真实结果如实进入既有生活投影：真读到只说开头摘录字数与边界、不泄漏正文、同一修订
 * 不再重挑；没读成说来源原因与 20 分钟/最多两次/两次后换材料的既有下一步。
 * 非材料阅读、pending、坏投影、已放下、过期与其它人的阅读都不产生说法；窄阅读问法只在
 * 既有话题门与归属检查通过、锚点确为有效材料阅读结果时才补充相关判断。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const activity = require('../src/main/companion/activity')
const picker = require('../src/main/companion/activityPick')
const stageRunner = require('../src/main/companion/stageRunner')
const focus = require('../src/shared/conversationFocus.cjs')
const subject = require('../src/main/companion/subject')

const T = Date.parse('2026-12-19T21:00:00+08:00')
const ROLE = 'role-a'
const V1 = '合成材料甲：按主题归置与按时间归置的区别。'
const V2 = '合成材料甲第二版：主题索引和时间顺序能够共存。'

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-read-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

/** 合成隔离世界：只运行真实 stageRunner 与既有 activity owner，材料与工作区全在临时目录。 */
function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h16-read-world-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let clock = T
  const ws = path.join(root, 'ws')
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  const calls = { preview: [], model: 0, speech: 0, fetch: 0 }
  let hook = () => {}
  let fileHook = () => {}
  let runner
  function boot () {
    runner = stageRunner.create({
      cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
      now: () => clock, monotonicNow: () => clock, rand: () => 0.99,
      roleId: () => ROLE, wsDir: () => ws, spaceDir: () => space,
      tastes: () => [{ what: '读文件', polarity: 'like', reason: '合成偏好：喜欢比较笔记的归置方式' }],
      goals: () => null,
      stage: { start () {}, done () {}, scene () {}, thinking () {}, line () {}, appendText () {},
        fileView (v) { calls.preview.push(v); fileHook(v) } },
      llm: null, llmCfg: () => null,
      say: async () => { calls.speech++; return null },
      fetchImpl: async () => { calls.fetch++; throw Error('external-forbidden') },
      sleep: async () => { hook(); clock += 1 },
      userBusy: () => false,
      workGate: () => ({ ok: true }),
      spark: { claim: () => ({ ok: true }), release () {}, readGates: () => ({}) }
    })
    return runner
  }
  function write (relative, body, mtime = clock) {
    const file = path.join(space, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
    fs.utimesSync(file, new Date(mtime), new Date(mtime))
    return file
  }
  boot()
  return { ws, space, calls, write, boot, runner: () => runner, now: () => clock,
    advance (ms) { clock += ms }, hook (v) { hook = v }, fileHook (v) { fileHook = v },
    current: () => activity.current(ws), history: () => activity.recent({ dir: ws, limit: 120 }) }
}

test('H1.6-read 真实读到：投影说出摘录字数/非亲历边界、不泄漏正文，下一次不再重挑同一修订', async (t) => {
  const w = world(t)
  w.write('a.md', V1)
  await w.runner().runSession()
  const p = w.current()
  assert.equal(p.status, 'done')
  assert.equal(p.goal.type, 'material-reading')
  assert.equal(p.goal.outcome.status, 'read')
  assert.equal(p.goal.outcome.readChars, V1.length)
  assert.equal(p.goal.outcome.sourceSha256, p.goal.source.sha256)
  assert.equal(w.calls.preview.length, 1)
  assert.equal(w.calls.preview[0].body, V1)
  const now = w.now()
  const block = activity.blockOf(p, { now })
  assert.match(block, /这次真读到了《a\.md》开头摘录 \d+ 个字/)
  assert.ok(block.includes('开头摘录 ' + V1.length + ' 个字'))
  assert.match(block, /读到的只是原文摘录/)
  assert.match(block, /不代表全文读完/)
  assert.match(block, /不当作自己的亲身经历/)
  assert.match(block, /不会再反复重挑/)
  assert.ok(!/合成材料甲|主题归置/.test(block), '不把来源正文原句带进生活投影')
  assert.ok(!/没读成|先放一放/.test(block), '读成了就不说没读成')
  // 窄阅读问法只在这份有效结果作为锚点时成立
  assert.equal(activity.materialAskRelates(p, '刚才那份材料读得怎么样？', now), true)
  assert.equal(activity.materialAskRelates(p, '读完了吗？', now), true)
  // 下一次选择真的消费结果：同一修订已读 → 不重挑（只靠历史也成立）
  const same = picker.materialChoice({ now: now + 1, current: null, history: [p], materials: [p.goal.source],
    materialCoveredSince: 0, tastes: [], goals: [] }, now + 1)
  assert.equal(same.empty, true, '同一修订已读，不应再次生成阅读意图')
  assert.notEqual(same.why, 'material-intent')
  // 新修订仍是合法的新选择，并读到新的真实字数
  w.advance(1000)
  w.write('a.md', V2)
  await w.runner().runSession()
  const next = w.current()
  assert.notEqual(next.activityId, p.activityId)
  assert.equal(next.goal.outcome.status, 'read')
  assert.equal(next.goal.outcome.readChars, V2.length)
  assert.notEqual(next.goal.source.sha256, p.goal.source.sha256)
  const block2 = activity.blockOf(next, { now: w.now() })
  assert.ok(block2.includes('开头摘录 ' + V2.length + ' 个字'))
  assert.ok(!/合成材料甲第二版/.test(block2))
  assert.equal(w.calls.model + w.calls.speech + w.calls.fetch, 0)
})

test('H1.6-read 真实受阻两次：第一次说原因与 20 分钟/最多两次/到点可再试，第二次说先放一放换别的材料；下一选择按既有结果消费', async (t) => {
  const w = world(t)
  const file = w.write('a.md', V1)
  let remove = true
  w.fileHook(() => { if (remove) { try { fs.unlinkSync(file) } catch { } } })
  await w.runner().runSession()
  const p1 = w.current()
  assert.equal(p1.status, 'paused')
  assert.equal(p1.pauseWhy, 'source-unavailable')
  assert.equal(p1.goal.outcome.status, 'blocked')
  assert.equal(p1.goal.outcome.attempts, 1)
  assert.equal(p1.goal.outcome.reason, 'source-unavailable')
  const now1 = w.now()
  const b1 = activity.blockOf(p1, { now: now1 })
  assert.match(b1, /这次没读成：来源现在读不到了/)
  assert.match(b1, /先等 20 分钟再回去试一次/)
  assert.match(b1, /这份材料最多试两次/)
  assert.match(b1, /两次都没读成会先换别的材料/)
  assert.ok(!/这次真读到了|合成材料甲/.test(b1), '不冒充读到、不泄漏来源正文')
  assert.equal(activity.materialAskRelates(p1, '刚才那份材料读得怎么样？', now1), true)
  // 未到点：下一次选择等待这一份，不重开也不换掉；到点才允许再试
  const waiting = picker.materialChoice({ now: now1 + 1000, current: p1, history: [p1], materials: [p1.goal.source],
    materialCoveredSince: 0, tastes: [], goals: [] }, now1 + 1000)
  assert.equal(waiting.wait, true)
  assert.equal(waiting.why, 'material-retry-wait')
  // 恢复同一来源；到点后真实重试一次并在预览时再次遇到来源不可用 → 第 2 次受阻
  remove = false
  w.write('a.md', V1)
  const left = p1.goal.outcome.retryAt - w.now()
  if (left > 1) w.advance(left - 1)
  await w.runner().runSession()
  assert.equal(w.calls.preview.length, 1, '到点前不重复预览')
  remove = true
  w.advance(2)
  await w.runner().runSession()
  const p2 = w.current()
  assert.equal(p2.activityId, p1.activityId, '同一次意图再试一次')
  assert.equal(p2.status, 'paused')
  assert.equal(p2.goal.outcome.status, 'blocked')
  assert.equal(p2.goal.outcome.attempts, 2)
  assert.equal(w.calls.preview.length, 2)
  const now2 = w.now()
  const b2 = activity.blockOf(p2, { now: now2 })
  assert.match(b2, /这次还是没读成：来源现在读不到了/)
  assert.match(b2, /这份材料已经连着两次没读成/)
  assert.match(b2, /先放一放/)
  assert.match(b2, /接下来换别的材料/)
  assert.ok(!/最多试两次|这次真读到了|合成材料甲/.test(b2))
  assert.equal(activity.materialAskRelates(p2, '读得怎么样？', now2), true)
  // 两次受阻后：原来源排除并让位给另一份真实新材料，不再反复试同一份
  const other = { space: p2.goal.source.space, relative: 'b.md', sha256: 'b'.repeat(64), bytes: 24, mtime: now2 }
  const onlySame = picker.materialChoice({ now: now2 + picker.MATERIAL_RETRY_MS + 1, current: p2, history: [p2], materials: [p2.goal.source],
    materialCoveredSince: 0, tastes: [], goals: [] }, now2 + picker.MATERIAL_RETRY_MS + 1)
  assert.equal(onlySame.wait, true)
  assert.equal(onlySame.why, 'material-retry-exhausted')
  const switched = picker.materialChoice({ now: now2 + picker.MATERIAL_RETRY_MS + 1, current: p2, history: [p2], materials: [p2.goal.source, other],
    materialCoveredSince: 0, tastes: [], goals: [] }, now2 + picker.MATERIAL_RETRY_MS + 1)
  assert.equal(switched.kind, 'files')
  assert.equal(switched.why, 'material-intent')
  assert.equal(switched.material.relative, 'b.md')
  assert.equal(w.calls.model + w.calls.speech + w.calls.fetch, 0)
})

test('H1.6-read 受阻阶段与原因文案：未到点/到点/重试运行中/改版二次受阻；pending 与结果保存失败不冒充读到', (t) => {
  const ws = workspace(t)
  const source = { space: path.join(ws, 'her-space'), relative: 'dir/笔记.md', sha256: 'a'.repeat(64), bytes: 20, mtime: T - 1000 }
  const p = activity.begin({ dir: ws, now: T, kind: 'files', roleId: ROLE, reason: '想读点材料',
    goal: { type: 'material-reading', version: 1, source, motivation: { source: 'new-material', evidence: 'x' },
      expected: 'read-source-excerpt', nextStep: '读开头', outcome: { status: 'pending', attempts: 0 } } })
  // pending：没有结果就不说读到或没读成
  const pendingBlock = activity.blockOf(p, { now: T + 1 })
  assert.match(pendingBlock, /你手上正做着：翻自己的文件夹/)
  assert.ok(!/这次真读到了|这次没读成/.test(pendingBlock))
  assert.equal(activity.materialAskRelates(p, '读得怎么样？', T + 1), false)
  // 第一次受阻：来源读不到（owner 先记下结果；本场随后由 stageRunner 以 paused 收尾）
  const b1 = activity.noteMaterialResult(p.activityId, { dir: ws, status: 'blocked', reason: 'source-unavailable', sourceSha256: source.sha256, now: T + 1000 })
  assert.ok(b1 && b1.goal.outcome.status === 'blocked' && b1.goal.outcome.attempts === 1)
  assert.equal(b1.status, 'running')
  assert.match(activity.blockOf(b1, { now: T + 1500 }), /上次没读成：来源现在读不到了。现在正在再回去试一次/)
  assert.ok(!/先等 20 分钟|这次真读到了/.test(activity.blockOf(b1, { now: T + 1500 })))
  const p1 = activity.finish(p.activityId, { dir: ws, status: 'paused', why: 'source-unavailable', now: T + 1600 })
  assert.ok(p1 && p1.status === 'paused' && p1.goal.outcome.attempts === 1)
  assert.match(activity.blockOf(p1, { now: T + 2000 }), /这次没读成：来源现在读不到了。先等 20 分钟再回去试一次/)
  const dueBlock = activity.blockOf(p1, { now: p1.goal.outcome.retryAt })
  assert.match(dueBlock, /上次没读成：来源现在读不到了。等的时间到了，现在可以再回去试一次（这份材料最多试两次）/)
  assert.ok(!/先等 20 分钟/.test(dueBlock))
  assert.equal(activity.materialAskRelates(p1, '读得怎么样？', p1.goal.outcome.retryAt), true)
  // 到点恢复为 running（还未有第二次结果）：如实说正在再试一次
  const resumed = activity.resume(p.activityId, { dir: ws, now: p1.goal.outcome.retryAt + 1 })
  assert.ok(resumed && resumed.status === 'running')
  const runningBlock = activity.blockOf(resumed, { now: p1.goal.outcome.retryAt + 2 })
  assert.match(runningBlock, /上次没读成：来源现在读不到了。现在正在再回去试一次/)
  assert.ok(!/先等 20 分钟/.test(runningBlock))
  assert.equal(activity.materialAskRelates(resumed, '读得怎么样？', p1.goal.outcome.retryAt + 2), true)
  // 第二次受阻：原因改为来源改版，说连着两次没读成并先放下
  const b2 = activity.noteMaterialResult(p.activityId, { dir: ws, status: 'blocked', reason: 'source-revision-changed', sourceSha256: source.sha256, now: p1.goal.outcome.retryAt + 100 })
  assert.ok(b2 && b2.goal.outcome.status === 'blocked' && b2.goal.outcome.attempts === 2)
  const b2Text = activity.blockOf(b2, { now: p1.goal.outcome.retryAt + 200 })
  assert.match(b2Text, /这次还是没读成：来源在这期间又变了，不是刚才预览的那一版。这份材料已经连着两次没读成，先放一放，接下来换别的材料/)
  assert.ok(!/最多试两次|这次真读到了|合成材料甲/.test(b2Text))
  // 12 小时后不补演
  assert.equal(activity.blockOf(b2, { now: b2.updatedAt + activity.STALE_MS + 1 }), '')
  assert.equal(activity.materialAskRelates(b2, '读得怎么样？', b2.updatedAt + activity.STALE_MS + 1), false)
  // 结果没保存（outcome 仍 pending）与用户明确放下：都不冒充读到/没读成
  const ws2 = workspace(t)
  const p2 = activity.begin({ dir: ws2, now: T, kind: 'files', roleId: ROLE, reason: '想读点材料',
    goal: { type: 'material-reading', version: 1, source: { ...source, space: path.join(ws2, 'her-space') },
      expected: 'read-source-excerpt', nextStep: '读开头', outcome: { status: 'pending', attempts: 0 } } })
  const paused = activity.finish(p2.activityId, { dir: ws2, status: 'paused', why: 'material-result-save-failed', now: T + 1000 })
  assert.ok(paused && paused.status === 'paused')
  const saveFailBlock = activity.blockOf(paused, { now: T + 2000 })
  assert.ok(!/这次真读到了|这次没读成|先放一放/.test(saveFailBlock))
  assert.equal(activity.materialAskRelates(paused, '读得怎么样？', T + 2000), false)
  const ws3 = workspace(t)
  const p3 = activity.begin({ dir: ws3, now: T, kind: 'files', roleId: ROLE, reason: '想读点材料',
    goal: { type: 'material-reading', version: 1, source, expected: 'read-source-excerpt', outcome: { status: 'read', readChars: 5, sourceSha256: source.sha256 } } })
  const withdrawn = activity.finish(p3.activityId, { dir: ws3, status: 'abandoned', why: 'user-changed-mind', now: T + 1000 })
  assert.equal(withdrawn.status, 'abandoned')
  assert.ok(!/这次真读到了|这次没读成|先放一放/.test(activity.blockOf(withdrawn, { now: T + 2000 })))
  assert.equal(activity.materialAskRelates(withdrawn, '读得怎么样？', T + 2000), false)
})

test('H1.6-read 配对反例与话题门：坏/缺/非材料结果不产生说法；窄阅读问法放行她的事，挡住无关与别人的阅读', () => {
  const source = { space: 'scope', relative: 'dir/笔记.md', sha256: 'a'.repeat(64), bytes: 20, mtime: T - 1000 }
  const readProj = (extra = {}) => ({
    activityId: 'act_fixture', kind: 'files', status: 'paused', roleId: ROLE, workspace: 'ws', updatedAt: T,
    pauseWhy: 'user-talking', goal: { type: 'material-reading', version: 1, source,
      outcome: { status: 'read', readChars: 12, sourceSha256: source.sha256 } }, ...extra
  })
  const base = readProj()
  const block = activity.blockOf(base, { now: T + 1 })
  assert.match(block, /这次真读到了《笔记\.md》开头摘录 12 个字/)
  assert.match(block, /读到的只是原文摘录，不代表全文读完，也不当作自己的亲身经历；这次修订已经读过，不会再反复重挑/)
  // 非材料阅读：原有翻文件口径保留，不套阅读结果
  const plainFiles = { activityId: 'act_plain', kind: 'files', status: 'paused', updatedAt: T, pauseWhy: 'user-talking', goal: { type: 'activity' } }
  const plainBlock = activity.blockOf(plainFiles, { now: T + 1 })
  assert.match(plainBlock, /翻自己的文件夹/)
  assert.ok(!/这次真读到了|这次没读成|先放一放/.test(plainBlock))
  assert.equal(activity.materialAskRelates(plainFiles, '刚才那份材料读得怎么样？', T + 1), false)
  // 坏投影 / 缺字段：一律不猜
  const bad = [
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'pending' } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: 0, sourceSha256: source.sha256 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: 601, sourceSha256: source.sha256 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: 12.5, sourceSha256: source.sha256 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: '12', sourceSha256: source.sha256 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: 12, sourceSha256: 'b'.repeat(64) } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'read', readChars: 12 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 0, reason: 'source-unavailable', retryAt: T + 1200000 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 3, reason: 'source-unavailable', retryAt: T + 1200000 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 1, reason: 'unknown-reason', retryAt: T + 1200000 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 1, reason: 'source-unavailable' } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 2, reason: 'source-unavailable' } } }),
    readProj({ status: 'done', goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 1, reason: 'source-unavailable', retryAt: T + 1200000 } } }),
    readProj({ status: 'abandoned', goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 1, reason: 'source-unavailable', retryAt: T + 1200000 } } }),
    readProj({ goal: { type: 'material-reading', version: 2, source, outcome: { status: 'read', readChars: 12, sourceSha256: source.sha256 } } }),
    readProj({ goal: { type: 'material-reading', version: 1, source, outcome: { status: 'weird' } } })
  ]
  for (const [i, p] of bad.entries()) {
    const text = activity.blockOf(p, { now: T + 1 })
    assert.ok(!/这次真读到了|这次没读成|这次还是没读成|上次没读成|先放一放/.test(text), 'bad projection must not claim read/blocked: ' + i)
    assert.equal(activity.materialAskRelates(p, '读得怎么样？', T + 1), false, 'bad projection must not open reading topic: ' + i)
  }
  assert.ok(!/这次真读到了|这次没读成/.test(activity.blockOf(null) + activity.blockOf({})))
  // 有效的 running blocked 1 次：投影说正在再试一次，并允许窄阅读问法
  const runningBlocked = readProj({ status: 'running', updatedAt: T, goal: { type: 'material-reading', version: 1, source, outcome: { status: 'blocked', attempts: 1, reason: 'source-unavailable', retryAt: T + 1200000 } } })
  assert.match(activity.blockOf(runningBlocked, { now: T + 1 }), /现在正在再回去试一次/)
  assert.equal(activity.materialAskRelates(runningBlocked, '读得怎么样？', T + 1), true)
  // 过期不补演；时钟回拨不补演
  assert.equal(activity.blockOf(base, { now: T + activity.STALE_MS + 1 }), '')
  assert.equal(activity.materialAskRelates(base, '读得怎么样？', T + activity.STALE_MS + 1), false)
  assert.equal(activity.materialAskRelates({ ...base, updatedAt: T + 1000 }, '读得怎么样？', T), false)
  // 话题门：原通用门对「材料读得怎么样」不开；本包的窄问法只在锚点就是有效材料结果时补充放行
  const q = '刚才那份材料读得怎么样？'
  assert.equal(subject.relates(q, subject.snapshot({ project: null, now: T })), false, '原通用门不含阅读问法')
  assert.equal(focus.canDiscuss(focus.intent(q), q, base), true)
  assert.equal(activity.materialAskRelates(base, q, T + 1), true)
  for (const text of ['刚才那份材料读得怎么样？', '那份材料读完了吗？', '读完了吗？', '你刚才在读什么？', '翻到什么了？', '材料还读吗？', '你刚才读得怎么样']) {
    assert.equal(activity.materialAskRelates(base, text, T + 1), true, 'related reading question should open: ' + text)
  }
  for (const text of ['午饭吃什么？', '我读了一篇文章', '今天读了一本书', '我在读英语', '我同事读得怎么样？', '他刚才读得怎么样？', '这个文件怎么改', '转发一篇文章给你看看', '', 'x'.repeat(300) + '读得怎么样']) {
    assert.equal(activity.materialAskRelates(base, text, T + 1), false, 'unrelated/other reader must stay closed: ' + text)
  }
  assert.equal(focus.canDiscuss(focus.intent('先不聊材料了'), '先不聊材料了', base), false)
  assert.equal(focus.canDiscuss(focus.intent('说回刚才那件事'), '说回刚才那件事', base), false)
})

test('H1.6-read 接线: blockOf 追加材料结果行，preoccBlock 只在原相关门与归属检查之后用窄阅读问法补充', () => {
  const actSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activity.js'), 'utf8')
  assert.match(actSrc, /const MATERIAL_WHY_LABEL = \{\s*'source-unavailable': '来源现在读不到了',\s*'source-revision-changed': '来源在这期间又变了，不是刚才预览的那一版'\s*\}/)
  assert.match(actSrc, /const MATERIAL_ASK_RE = \//)
  assert.match(actSrc, /function materialOutcomeLine \(proj, t\)/)
  assert.match(actSrc, /if \(!proj \|\| proj\.kind !== 'files' \|\| proj\.status === 'abandoned'\) return ''/)
  assert.match(actSrc, /outcome\.status === 'read'/)
  assert.match(actSrc, /outcome\.sourceSha256 !== source\.sha256/)
  assert.match(actSrc, /outcome\.status === 'blocked'/)
  assert.match(actSrc, /if \(!Number\.isSafeInteger\(attempts\) \|\| attempts < 1 \|\| attempts > 2\) return ''/)
  assert.match(actSrc, /function materialAskRelates \(proj, text, now\)/)
  assert.match(actSrc, /const otherReader =/)
  const blockFn = actSrc.slice(actSrc.indexOf('function blockOf (proj, o)'), actSrc.indexOf('const PUT_DOWN_LINE') > actSrc.indexOf('function blockOf (proj, o)') ? actSrc.indexOf('function putDownBlock (pd, o)') : actSrc.indexOf('function putDownBlock (pd, o)'))
  assert.match(blockFn, /const materialLine = materialOutcomeLine\(proj, t\)/)
  assert.match(blockFn, /if \(failureLine\) parts\.push\(failureLine\)\s*if \(materialLine\) parts\.push\(materialLine\)/)
  assert.ok(actSrc.includes('materialHistory, materialAskRelates'))
  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const pre = host.slice(host.indexOf('function preoccBlock'), host.indexOf('function lifeBlocksNow'))
  assert.ok(pre.indexOf("if (mode === 'drop' || mode === 'return') return ''") > 0)
  const g0 = pre.indexOf('topic.canDiscuss(mode, userText, anchor)')
  const own = pre.indexOf('anchor.roleId === character.get()?.id')
  const rel = pre.indexOf('subjectMod.relates(userText, subjectMod.snapshot({ project: ap, now: t })) ||')
  const ask = pre.indexOf("!!(anchor && anchor.kind === 'files' && activity.materialAskRelates(anchor, userText, t))")
  const branch = pre.indexOf('if (related) {')
  assert.ok(g0 > 0 && own > g0 && rel > own && ask > rel && branch > ask, '窄阅读问法只在原话题门与归属检查之后、原 related 分支之前补充')
  assert.match(pre, /activity\.blockOf\(anchor, \{ now: t, retryNote \}\)/)
  // 不把材质判定搬进通用 subject 门，也不改选场/尝试反馈 owner
  const subjSrc = fs.readFileSync(path.join(APP, 'src/main/companion/subject.js'), 'utf8')
  assert.ok(!/materialAskRelates|material-reading/.test(subjSrc))
})
