'use strict'
/**
 * 0.82.0 任务书阶段 2：所有通道共享同一段生活（活动投影）。
 *
 * 失败场景（改之前的状态，本文件就是它的可复现证据）：
 *   · 小屏幕写作（stageRunner.sceneWrite）把进度放在函数内的局部变量 ctx 里，
 *     场景一结束就没了；聊天侧 preoccBlock 只读 autonomy.status().running，
 *     所以问她「你在写什么」「刚写到哪」，她只能答「在忙自己的事」或者干脆编。
 *   · 重启后没有任何检查点：她「关机那一晚一直写到一半」这种补造经历无法被拦住，
 *     因为根本没有「那一刻她在做什么、做到哪」的记录。
 *
 * 现在的契约：
 *   1. activity 是**唯一权威**的活动投影（没有第二套进度变量）。字段按任务书：
 *      activityId / kind / status / reason / progress / nextStep / artifactRef /
 *      updatedAt / sourceEventIds（+ depth 区分「只看过标题」和「真看过内容」）。
 *   2. 状态由事件重建：current.json 丢了也能从 ledger.jsonl 重放出同一份投影。
 *   3. reconcile 把上次进程残留的 running 判成 paused：关机期间她没在做事，
 *      不补造经历；offlineMs 记下来，心事块里要说得像真的（「那次被关机打断了」）。
 *   4. 没看完的东西不许说看完：depth='listed' 时注入文本必须自带上限说明。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')

function tmpWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-act-'))
}

test('begin：投影字段齐全，落盘为 running', () => {
  const ws = tmpWs()
  const t0 = 1_700_000_000_000
  const p = activity.begin({
    kind: 'write',
    reason: '想把攒着的念头落到纸上',
    nextStep: '接着往下写',
    dir: ws,
    now: () => t0,
    sourceEventIds: ['stage:scene:write']
  })
  for (const k of ['activityId', 'kind', 'status', 'reason', 'progress', 'nextStep', 'artifactRef', 'updatedAt', 'startedAt', 'sourceEventIds']) {
    assert.ok(k in p, '缺字段 ' + k)
  }
  assert.equal(p.status, 'running')
  assert.equal(p.updatedAt, t0)
  const cur = activity.current(ws)
  assert.equal(cur.activityId, p.activityId, '读回来同一份投影')
  assert.equal(cur.status, 'running')
})

test('step：进展更新 + 事件落账（产物引用带 mtime，能证明是真实文件）', () => {
  const ws = tmpWs()
  const file = path.join(ws, 'her-space', '小屏幕手记.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '## 2026-11-17 19:30\n今天忽然想起小时候的事……\n', 'utf8')
  let t = 1_700_000_000_000
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t, sourceEventIds: ['stage:scene:write'] })
  t += 60_000
  const p2 = activity.step(p.activityId, {
    text: '写到「今天忽然想起小时候的事」，正卡在怎么接下去',
    nextStep: '把那个下午写完',
    artifactRef: { path: file, bytes: fs.statSync(file).size, mtime: fs.statSync(file).mtimeMs },
    depth: 'written',
    sourceEventIds: ['stage:write:chunk-1'],
    dir: ws,
    now: () => t
  })
  assert.equal(p2.activityId, p.activityId, '续写同一活动，不新开')
  assert.match(p2.progress.text, /今天忽然想起/)
  assert.equal(p2.progress.at, t)
  assert.equal(p2.depth, 'written')
  assert.ok(p2.artifactRef && p2.artifactRef.bytes > 0, '产物引用要有真实字节数')
  assert.deepEqual(p2.sourceEventIds, ['stage:scene:write', 'stage:write:chunk-1'], '事实来源累积')
})

test('状态机：running → paused → running → done，暂停原因保留', () => {
  const ws = tmpWs()
  let t = 1_700_000_000_000
  const p = activity.begin({ kind: 'bili', reason: '随手刷一下', dir: ws, now: () => t })
  t += 1000
  const paused = activity.pause(p.activityId, { why: 'user-talk', dir: ws, now: () => t })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseWhy, 'user-talk')
  t += 1000
  const resumed = activity.resume(p.activityId, { dir: ws, now: () => t })
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.pauseWhy, '', '恢复后清掉暂停原因')
  t += 1000
  const done = activity.finish(p.activityId, { status: 'done', text: '刷了会儿热门', dir: ws, now: () => t })
  assert.equal(done.status, 'done')
  assert.equal(done.finishedAt, t)
  assert.equal(activity.current(ws).status, 'done', '完成态保留在投影里（用来回答「刚才在干嘛」）')
})

test('reconcile：上次进程留下的 running → paused（关机期间没在做事，不补造经历）', () => {
  const ws = tmpWs()
  const bootAt = 1_700_000_900_000
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => 1_700_000_000_000 })
  activity.step(p.activityId, { text: '写到第二段', nextStep: '写完它', dir: ws, now: () => 1_700_000_100_000 })
  const r = activity.reconcile({ dir: ws, bootAt, now: () => bootAt })
  assert.equal(r.changed, 1, '有一条被改判')
  const cur = activity.current(ws)
  assert.equal(cur.status, 'paused')
  assert.equal(cur.pauseWhy, 'app-restart')
  assert.ok(cur.offlineMs >= 800_000, '关机跨度要记下来: ' + cur.offlineMs)
  assert.equal(cur.nextStep, '写完它', '下一步保留，便于续接')
  // 幂等：再跑一次不重复改判
  assert.equal(activity.reconcile({ dir: ws, bootAt, now: () => bootAt }).changed, 0)
})

test('reconcile 不动本次进程里刚开始的活动', () => {
  const ws = tmpWs()
  const t = 1_700_000_000_000
  activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t + 5000 })
  const r = activity.reconcile({ dir: ws, bootAt: t, now: () => t + 6000 })
  assert.equal(r.changed, 0, '启动之后才开始的，不是残留')
  assert.equal(activity.current(ws).status, 'running')
})

test('投影能从事件重建（current.json 丢了也不瞎）', () => {
  const ws = tmpWs()
  let t = 1_700_000_000_000
  const p = activity.begin({ kind: 'files', reason: '想翻翻旧东西', dir: ws, now: () => t })
  t += 1000
  activity.step(p.activityId, { text: '重读到《夏天的记录》', dir: ws, now: () => t })
  const before = activity.current(ws)
  fs.rmSync(activity.currentFile(ws))
  const after = activity.rebuildFromLedger(ws)
  assert.ok(after, 'ledger 还在就能重建')
  assert.equal(after.activityId, before.activityId)
  assert.equal(after.progress.text, before.progress.text)
  assert.equal(after.kind, 'files')
})

test('reconcile 核查产物：文件没了就撤掉引用并说清（别拿不存在的文件说事）', () => {
  const ws = tmpWs()
  const t = 1_700_000_000_000
  const gone = path.join(ws, 'her-space', '已经被删掉的手记.md')
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t })
  activity.step(p.activityId, {
    text: '在《小屏幕手记》里写了一小段',
    artifactRef: { path: gone, bytes: 120, mtime: t },
    depth: 'written',
    dir: ws,
    now: () => t + 1000
  })
  activity.reconcile({ dir: ws, bootAt: t + 5000, now: () => t + 5000 })
  const cur = activity.current(ws)
  assert.equal(cur.artifactRef, null, '文件不见了就不该继续引用')
  assert.match(cur.progress.text, /文件现在不在了/, '要说清: ' + cur.progress.text)
})

test('reconcile 核查产物：文件还在就刷新真实字节数', () => {
  const ws = tmpWs()
  const t = 1_700_000_000_000
  const f = path.join(ws, 'her-space', '手记.md')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, '一二三四五', 'utf8')
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t })
  activity.step(p.activityId, { text: '写了五个字', artifactRef: { path: f, bytes: 1, mtime: 1 }, dir: ws, now: () => t + 1000 })
  activity.reconcile({ dir: ws, bootAt: t + 5000, now: () => t + 5000 })
  const cur = activity.current(ws)
  assert.ok(cur.artifactRef, '文件在就保留引用')
  assert.equal(cur.artifactRef.bytes, fs.statSync(f).size, '字节数以真实文件为准')
})

test('blockOf：进行中/暂停/只看过标题，三套措辞各自成立', () => {
  const ws = tmpWs()
  let t = 1_700_000_000_000
  const w = activity.begin({ kind: 'write', reason: '有些话想写下来', dir: ws, now: () => t })
  t += 1000
  activity.step(w.activityId, { text: '写到「今天忽然想起小时候的事」', nextStep: '把那个下午写完', depth: 'written', dir: ws, now: () => t })
  const b1 = activity.blockOf(activity.current(ws), { now: t })
  assert.match(b1, /数字手记活动正在进行/)
  assert.doesNotMatch(b1, /小时候的事|那个下午/, '作品片段和由它生成的下一步不作为作者亲历')
  assert.match(b1, /下一步：继续保存数字手记草稿/, '由宿主工作状态给出真实下一步')

  const b = activity.begin({ kind: 'bili', reason: '随手刷', dir: ws, now: () => t })
  t += 1000
  activity.step(b.activityId, { text: '停在《某个视频》', depth: 'listed', dir: ws, now: () => t })
  const b2 = activity.blockOf(activity.current(ws), { now: t })
  assert.match(b2, /标题和简介/, '只看过标题就必须承认只看过标题')
  assert.ok(!/看完了|看完了整个|了解了内容/.test(b2), '不许把 lista 说成看完: ' + b2)

  const p = activity.pause(b.activityId, { why: 'user-talk', dir: ws, now: () => t })
  const b3 = activity.blockOf(p, { now: t })
  assert.match(b3, /打断|搁下|停/, '暂停要有暂停的说法: ' + b3)

  const r = activity.reconcile
  assert.equal(typeof r, 'function')
})

test('blockOf：被关机打断的那次，措辞不许暗示关机期间还在做事', () => {
  const ws = tmpWs()
  const t0 = 1_700_000_000_000
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t0 })
  activity.step(p.activityId, { text: '写到一半', nextStep: '接下去', dir: ws, now: () => t0 + 1000 })
  const boot = t0 + 8 * 3600 * 1000
  activity.reconcile({ dir: ws, bootAt: boot, now: () => boot })
  const txt = activity.blockOf(activity.current(ws), { now: boot })
  assert.match(txt, /关机|关掉|没在|停/, '要说清是关掉了: ' + txt)
  assert.ok(!/一直写|写了一整夜|写到现在/.test(txt), '不许补造关机期间的活动')
})

test('空闲太久（>12h）不把旧活动当「此刻正干着」', () => {
  const ws = tmpWs()
  const t0 = 1_700_000_000_000
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t0 })
  const txt = activity.blockOf(activity.current(ws), { now: t0 + 13 * 3600 * 1000 })
  assert.equal(txt, '', '过期投影不进提示词（过期表达不补演）')
  assert.ok(p.activityId)
})

test('接线唯一：心事块只从 activity 读活动事实，没有第二套进度变量', () => {
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = idx.indexOf('function preoccBlock')
  const end = idx.indexOf('\n}', start)
  const fn = idx.slice(start, end)
  assert.ok(fn.includes('activity.current('), 'preoccBlock 读投影')
  assert.ok(fn.includes('activity.blockOf('), 'preoccBlock 用同一套措辞')
  // 旧的 autonomy.status().running 布尔只在投影为空时兜底
  const fallback = fn.indexOf('if (!actBlock)')
  const legacy = fn.indexOf('autonomyInst.status()')
  assert.ok(fallback > 0 && legacy > fallback, '旧布尔必须排在投影兜底位置: fallback=' + fallback + ' legacy=' + legacy)
  // 落盘重建 + 对账接线（重启检查产物/状态）
  assert.ok(idx.includes('activity.reconcile({ bootAt: BOOT_AT })'), '启动对账已接')
  assert.ok(idx.includes('activity.rebuildFromLedger()'), '快照丢了能从账本重放')
  // 小屏/自主活动两个写入方都接了投影
  const stage = fs.readFileSync(path.join(__dirname, '../src/main/companion/stageRunner.js'), 'utf8')
  assert.ok(stage.includes('act.begin(') && stage.includes('act.step(') && stage.includes('act.finish('), 'stage 三个动作都落投影')
  const auto = fs.readFileSync(path.join(__dirname, '../src/main/companion/autonomy.js'), 'utf8')
  assert.ok(auto.includes("kind: 'autonomy-' + runner.kind"), '自主活动也进同一份投影')
})

test('note 事件只留白名单字段（不许把内部东西漏进事件流）', () => {
  const ws = tmpWs()
  const t = 1_700_000_000_000
  activity.begin({ kind: 'daze', reason: '夜里发会儿呆', secret: '不该落盘', dir: ws, now: () => t })
  const led = fs.readFileSync(path.join(ws, 'pc', 'activity', 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(led.length >= 1)
  assert.ok(!JSON.stringify(led).includes('不该落盘'), '未声明字段不入账')
})
