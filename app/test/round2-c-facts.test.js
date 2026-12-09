'use strict'
/**
 * 0.86.0（第二轮 C）活动事实、恢复与角色归属
 *
 * C1 产物保存成功后才登记完成 —— 用真 stageRunner + 真 fs 失败（不 mock fs）
 * C2 快照重建的时间与状态 —— 用真 ledger 文件
 * C3 在途活动绑定角色与工作区 —— 用真 stageRunner，生成中途切换工作区
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

const T = 1_700_000_000_000
const HOUR = 3600 * 1000
const NOTE = stageRunner.NOTE_FILE

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-c-')) }
function stubStage (o) {
  const opt = o || {}
  return {
    start () { }, done () { }, scene () { }, fileView () { }, appendText () { },
    line () { },
    thinking (m) { if (opt.failThinking && /片段已保存/.test(String(m))) throw new Error('展示层挂了') }
  }
}
function logsCollector () { const a = []; return { a, log: (m) => a.push(String(m)) } }

/** 真 stageRunner，只在「模型/时钟/目录」上做注入 */
function makeRunner (o) {
  const opt = o || {}
  const got = logsCollector()
  let activeClock=0
  const sink = []
  const prevSinkSet = activity.setFinishSink
  return {
    logs: got.a,
    sink,
    runner: stageRunner.create({
      writeTargetChars:1, // an explicit tiny unit for save/rollback tests, not the default1000
      cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
      log: got.log,
      stage: stubStage({ failThinking: opt.failThinking }),
      llm: opt.llm || {
        chatStreamWriting: async ({ onDelta }) => {
          try { onDelta && onDelta('今天的字') } catch { }
          return { content: '今天的字' }
        }
      },
      llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
      wsDir: () => (typeof opt.ws === 'function' ? opt.ws() : opt.ws || ''),
      spaceDir: () => (typeof opt.space === 'function' ? opt.space() : opt.space || ''),
      tastes: () => [],
      sharedBlock: () => '',
      say: async () => null,
      waitVoiceDone: async () => true,
      wasInterrupted: () => false,
      now: () => (opt.now ? opt.now() : T+activeClock),
      monotonicNow:()=>activeClock,
      sleep: async ms => {activeClock+=ms},
      pickScene: () => opt.scene || 'write',
      userBusy: () => false,
      roleId: () => (typeof opt.roleId === 'function' ? opt.roleId() : opt.roleId || 'A'),
      activity,
      spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
    })
  }
}

/* ---------------- C1：保存成功才算写完 ---------------- */

test('C1-1 模型成功、目录建不出来：不记 done、不写「写了…」、不进完成候选', async () => {
  const dir = tmp()
  const blocked = path.join(dir, 'not-a-dir')
  fs.writeFileSync(blocked, 'x')   // 同名文件 → mkdirSync 失败（EEXIST）
  const said = []
  activity.setFinishSink((p) => said.push(p))
  const { runner, logs } = makeRunner({ ws: dir, space: blocked })
  try {
    await runner.runSession()
    const p = activity.current(dir)
    assert.ok(p, '有投影')
    assert.equal(p.status, 'paused', '保存失败不是完成')
    assert.equal(p.pauseWhy, 'save-failed')
    assert.equal(p.depth, '', '没有登记 written')
    assert.ok(!String((p.progress && p.progress.text) || '').includes('写了'), '不写真出来的进展')
    assert.equal(p.artifactRef, null, '不登记产物引用')
    assert.equal(said.length, 0, '失败不进完成候选')
    assert.ok(logs.some((m) => m.includes('手记落盘失败')), '失败留日志（带具体原因）')
    assert.ok(logs.some((m) => m.includes('不算完成')))
  } finally { activity.setFinishSink(null) }
})

test('C1-2 文件已存在且含旧内容、追加被拒：旧内容完整，不留半句', async () => {
  const dir = tmp()
  const ws = path.join(dir, 'her-space')
  fs.mkdirSync(ws, { recursive: true })
  const note = path.join(ws, NOTE)
  fs.writeFileSync(note, 'OLD-CONTENT-完整旧文', 'utf8')
  fs.chmodSync(note, 0o444)   // Windows 只读 → appendFileSync EPERM
  const { runner } = makeRunner({ ws: dir, space: ws })
  try {
    await runner.runSession()
    assert.equal(fs.readFileSync(note, 'utf8'), 'OLD-CONTENT-完整旧文', '一个字节都没变')
    const p = activity.current(dir)
    assert.equal(p.status, 'paused')
    assert.equal(p.pauseWhy, 'save-failed')
  } finally { try { fs.chmodSync(note, 0o644) } catch { } }
})

test('C1-3 轮转失败（归档目标只读）：算保存失败，旧文件不被删', async () => {
  const dir = tmp()
  const ws = path.join(dir, 'her-space')
  fs.mkdirSync(ws, { recursive: true })
  const note = path.join(ws, NOTE)
  fs.writeFileSync(note, '大文件'.repeat(200000), 'utf8')   // 超过 NOTE_MAX_BYTES
  const today = new Date(T).toISOString().slice(0, 10)
  const oldFile = path.join(ws, '小屏幕手记.old-' + today + '.md')
  fs.writeFileSync(oldFile, '已有一份备份', 'utf8')
  fs.chmodSync(oldFile, 0o444)   // rename 覆盖只读目标 → EPERM
  const { runner } = makeRunner({ ws: dir, space: ws })
  try {
    await runner.runSession()
    assert.ok(fs.existsSync(note), '旧文件还在（没有被吃掉）')
    const p = activity.current(dir)
    assert.equal(p.pauseWhy, 'save-failed')
  } finally { try { fs.chmodSync(oldFile, 0o644) } catch { } }
})

test('C1-4 保存成功后展示失败：文件已保存 → 仍算做完', async () => {
  const dir = tmp()
  const ws = path.join(dir, 'her-space')
  const said = []
  activity.setFinishSink((p) => said.push(p))
  const { runner } = makeRunner({ ws: dir, space: ws, failThinking: true })
  try {
    await runner.runSession()
    const p = activity.current(dir)
    assert.equal(p.status, 'done', '展示失败不影响「已经写进文件」这个事实')
    assert.ok(p.artifactRef && p.artifactRef.path.endsWith(NOTE))
    assert.ok(fs.readFileSync(path.join(ws, NOTE), 'utf8').includes('今天的字'))
    assert.equal(said.length, 1, '完成候选只登记一次')
  } finally { activity.setFinishSink(null) }
})

test('C1-5 失败后恢复重试：旧内容完整、没有重复段落', async () => {
  const dir = tmp()
  const ws = path.join(dir, 'her-space')
  fs.mkdirSync(ws, { recursive: true })
  const note = path.join(ws, NOTE)
  fs.writeFileSync(note, '旧的一段', 'utf8')
  fs.chmodSync(note, 0o444)
  const first = makeRunner({ ws: dir, space: ws })
  await first.runner.runSession()
  assert.equal(activity.current(dir).pauseWhy, 'save-failed')
  fs.chmodSync(note, 0o644)
  // 恢复后重试（同一目录）
  const second = makeRunner({ ws: dir, space: ws })
  await second.runner.runSession()
  const text = fs.readFileSync(note, 'utf8')
  assert.ok(text.startsWith('旧的一段'), '旧内容还在')
  assert.equal((text.match(/今天的字/g) || []).length, 1, '只写进去一次，没有重复段落')
  assert.equal(activity.current(dir).status, 'done')
})

test('C1-6 完成候选只在保存成功后登记（失败→0，成功→1）', async () => {
  const dir = tmp()
  const blocked = path.join(dir, 'nope')
  fs.writeFileSync(blocked, 'x')
  const seen = []
  activity.setFinishSink((p) => seen.push({ status: p.status, id: p.activityId }))
  try {
    await makeRunner({ ws: dir, space: blocked }).runner.runSession()
    assert.equal(seen.length, 0)
    const okDir = tmp()
    await makeRunner({ ws: okDir, space: path.join(okDir, 'her-space') }).runner.runSession()
    assert.equal(seen.length, 1)
    assert.equal(seen[0].status, 'done')
  } finally { activity.setFinishSink(null) }
})

/* ---------------- C2：重建的时间与状态 ---------------- */

test('C2-1 快照丢了、ledger 完整：状态与三个时间都恢复', () => {
  const dir = tmp()
  const p = activity.begin({ kind: 'write', reason: '想写', dir, now: () => T })
  activity.step(p.activityId, { text: '写到蝉声那段', nextStep: '接着写', dir, now: () => T + 60e3 })
  activity.finish(p.activityId, { status: 'paused', why: 'user-talking', dir, now: () => T + 120e3 })
  fs.unlinkSync(activity.currentFile(dir))   // 快照丢失

  const back = activity.rebuildFromLedger(dir)
  assert.equal(back.status, 'paused')
  assert.equal(back.pauseWhy, 'user-talking')
  assert.equal(back.startedAt, T, '开始时间是开始时那一刻，不是「现在」')
  assert.equal(back.progress.at, T + 60e3, '最近进展时间')
  assert.equal(back.finishedAt, T + 120e3, '结束时间')
  assert.equal(back.updatedAt, T + 120e3)
  assert.equal(back.progress.text, '写到蝉声那段')
})

test('C2-2 快照损坏 + 旧格式 ledger（没有 startedAt/updatedAt 字段）：按事件顺序推导', () => {
  const dir = tmp()
  fs.mkdirSync(path.dirname(activity.ledgerFile(dir)), { recursive: true })
  const rows = [
    { op: 'begin', at: T, activityId: 'act_old', kind: 'bili', status: 'running', progress: { text: '', at: T } },
    { op: 'step', at: T + 30e3, activityId: 'act_old', kind: 'bili', status: 'running', progress: { text: '看了两个视频', at: T + 30e3 }, depth: 'watched' }
  ]
  fs.writeFileSync(activity.ledgerFile(dir), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  fs.writeFileSync(activity.currentFile(dir), '{ 坏掉的 json', 'utf8')

  const back = activity.rebuildFromLedger(dir)
  assert.equal(back.activityId, 'act_old')
  assert.equal(back.status, 'running')
  assert.equal(back.startedAt, T, '从第一条 begin 的事件时间推出')
  assert.equal(back.updatedAt, T + 30e3, '最近一条事件的时间')
  assert.equal(back.depth, 'watched')
  assert.equal(back.finishedAt, 0, 'running 没有结束时间（不凭空造）')
})

test('C2-3 新鲜的 paused 重建后仍能进活动上下文（blockOf 有内容）', () => {
  const dir = tmp()
  const p = activity.begin({ kind: 'write', reason: '想写', dir, now: () => T })
  activity.step(p.activityId, { text: '在《手记》里写了「蝉声」', dir, now: () => T + 1000 })
  activity.finish(p.activityId, { status: 'paused', why: 'user-talking', dir, now: () => T + 2000 })
  fs.unlinkSync(activity.currentFile(dir))
  const back = activity.rebuildFromLedger(dir)
  const block = activity.blockOf(back, { now: T + 5000 })
  assert.ok(block.includes('蝉声'), '重建后上下文还能说出写到哪：' + block)
})

test('C2-4 running 跨重启：reconcile 转暂停，进度与产物引用保留', () => {
  const dir = tmp()
  const note = path.join(dir, 'note.md')
  fs.writeFileSync(note, 'hello', 'utf8')
  const p = activity.begin({ kind: 'write', reason: '想写', dir, now: () => T })
  activity.step(p.activityId, {
    text: '写了一半', artifactRef: { path: note, bytes: 5, mtime: T }, depth: 'written', dir, now: () => T + 1000
  })
  const r = activity.reconcile({ dir, bootAt: T + HOUR })
  assert.equal(r.changed, 1)
  assert.equal(r.proj.status, 'paused')
  assert.equal(r.proj.pauseWhy, 'app-restart')
  assert.equal(r.proj.offlineMs, HOUR - 1000)
  assert.equal(r.proj.progress.text, '写了一半', '检查点没被清')
  assert.equal(r.proj.artifactRef.bytes, 5)
  assert.equal(r.proj.startedAt, T, '开始时间保持原值')
})

test('C2-5 ledger 尾部损坏：恢复最后一条有效状态', () => {
  const dir = tmp()
  const p = activity.begin({ kind: 'write', reason: 'x', dir, now: () => T })
  activity.step(p.activityId, { text: '第二步', dir, now: () => T + 1000 })
  const f = activity.ledgerFile(dir)
  fs.appendFileSync(f, '{"op":"step","at":17', 'utf8')   // 半行
  fs.unlinkSync(activity.currentFile(dir))
  const back = activity.rebuildFromLedger(dir)
  assert.equal(back.progress.text, '第二步')
  assert.equal(back.updatedAt, T + 1000)
})

test('C2-6 过期活动不冒充当前进行中', () => {
  const dir = tmp()
  const p = activity.begin({ kind: 'write', reason: 'x', dir, now: () => T })
  activity.step(p.activityId, { text: '很久以前', dir, now: () => T })
  const back = activity.rebuildFromLedger(dir)
  assert.equal(activity.blockOf(back, { now: T + 13 * HOUR }), '', '过期不补演')
  assert.ok(activity.blockOf(back, { now: T + 1000 }).includes('很久以前'))
})

test('C2-7 产物消失：撤销引用并把状态说清', () => {
  const dir = tmp()
  const note = path.join(dir, 'gone.md')
  fs.writeFileSync(note, 'temp')
  const p = activity.begin({ kind: 'write', reason: 'x', dir, now: () => T })
  activity.step(p.activityId, { text: '写了一些', artifactRef: { path: note }, depth: 'written', dir, now: () => T + 1000 })
  fs.unlinkSync(note)
  const r = activity.reconcile({ dir, bootAt: T + HOUR })
  assert.equal(r.proj.artifactRef, null)
  assert.ok(r.proj.progress.text.includes('那个文件现在不在了'))
  assert.equal(r.proj.status, 'paused')
})

test('C2-8 重建后的事件行带身份与时间（下一轮不用再靠猜）', () => {
  const dir = tmp()
  const p = activity.begin({ kind: 'write', reason: 'x', dir, now: () => T, roleId: 'A' })
  const row = fs.readFileSync(activity.ledgerFile(dir), 'utf8').trim().split('\n').pop()
  const obj = JSON.parse(row)
  assert.equal(obj.startedAt, T)
  assert.equal(obj.updatedAt, T)
  assert.equal(obj.roleId, 'A')
  assert.equal(obj.workspace, dir)
  assert.ok(p.roleId === 'A')
})

/* ---------------- C3：在途活动绑定角色与工作区 ---------------- */

function deferred () {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('C3-1 角色 A 开始写 → 结果返回前切到 B：A 的产物只落 A，B 一点不沾', async () => {
  const rootA = tmp()
  const rootB = tmp()
  const spaceA = path.join(rootA, 'her-space')
  const spaceB = path.join(rootB, 'her-space')
  let curWs = rootA
  let curRole = 'A'
  const gate = deferred()
  const llm = {
    chatStreamWriting: async ({ onDelta }) => {
      await gate.promise              // 结果暂缓返回（这期间切角色）
      try { onDelta && onDelta('A 写的一段') } catch { }
      return { content: 'A 写的一段' }
    }
  }
  const { runner, logs } = makeRunner({
    ws: () => curWs,
    space: () => (curRole === 'A' ? spaceA : spaceB),
    roleId: () => curRole,
    llm
  })
  const run = runner.runSession()      // A 开始写
  await new Promise((r) => setTimeout(r, 30))
  // 切到 B（新角色/新工作区），并 stop 这一代
  curRole = 'B'
  curWs = rootB
  runner.stop()
  gate.resolve()
  await run

  // A 的投影在 A 的工作区，且正常收尾
  const pA = activity.current(rootA)
  assert.ok(pA, 'A 那边有投影')
  assert.equal(pA.roleId, 'A')
  assert.equal(pA.workspace, rootA)
  assert.equal(pA.status, 'paused', '切角色时A保留原工作区检查点，不误报完成')
  assert.ok(fs.readFileSync(path.join(spaceA, NOTE), 'utf8').includes('A 写的一段'), '产物落在 A')

  // B 那边什么都没有
  assert.equal(activity.current(rootB), null, 'B 没有 A 的活动')
  assert.ok(!fs.existsSync(path.join(spaceB, NOTE)), 'B 的目录里没有 A 的字')
  assert.ok(!logs.some((m) => m.includes('B 写')), '日志里没有 B 的产物')
})

test('C3-2 stop() 之后旧回调返回：不改新一代的活动计数与排期', async () => {
  const rootA = tmp()
  const gate = deferred()
  const llm = {
    chatStreamWriting: async () => { await gate.promise; return { content: '慢结果' } }
  }
  const { runner } = makeRunner({ ws: rootA, space: path.join(rootA, 'her-space'), llm })
  const before = runner.status().nextAt
  const run = runner.runSession()
  await new Promise((r) => setTimeout(r, 20))
  runner.stop()
  const afterStop = runner.status().nextAt
  gate.resolve()
  await run
  assert.equal(runner.status().nextAt, afterStop, '旧一代收尾不改下一场的排期')
  assert.equal(afterStop, before, 'stop() 只标记代次，不擅自改排期')
  assert.equal(activity.current(rootA).status, 'paused', '产物留在检查点，不残留running或误报done')
})

test('C3-3 同角色不同工作区：活动不会写到另一个工作区', async () => {
  const a = tmp()
  const b = tmp()
  const { runner } = makeRunner({ ws: b, space: path.join(b, 'her-space'), roleId: 'A' })
  // 先在工作区 a 里留一条在途活动
  const p = activity.begin({ kind: 'write', reason: 'x', dir: a, now: () => T, roleId: 'A', workspace: a })
  await runner.runSession()   // 这一场跑在 b
  const pa = activity.current(a)
  const pb = activity.current(b)
  assert.equal(pa.activityId, p.activityId)
  assert.equal(pa.status, 'running', 'a 的那条没被 b 的收尾改掉')
  assert.notEqual(pb.activityId, p.activityId)
  assert.equal(pb.workspace, b)
})
