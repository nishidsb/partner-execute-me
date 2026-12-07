'use strict'
/**
 * 0.88.0（第三轮返工 R7）长期运行、轮转与性能证据
 *
 * 修的是验收本身：
 *   · 旧 E19 用 `if (existsSync(ledger))` 包住核心检查——文件不存在时整段静默跳过，
 *     等于「没验」也算通过；
 *   · 路径手写死，没走 activity.ledgerFile()，改了目录结构就自动假通过；
 *   · 从没在隔离环境里真的跑到过轮转阈值。
 * 这里把三条都补上，并给出可复现的测量方法（同一条命令重跑得同一量级）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')
const projects = require('../src/main/companion/projects')
const pref = require('../src/main/companion/interactionPref')
const chatLife = require('../src/main/companion/chatLifecycle')

const T = new Date(2026, 10, 17, 15, 0, 0).getTime()
const DAY = 86400 * 1000
const LEDGER_MAX_BYTES = 512 * 1024

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r7-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

function makeRunner (o) {
  const opt = o || {}
  const ws = opt.ws
  const workspaceOf = opt.wsOf || (() => ws)
  const spaceOf = () => path.join(workspaceOf(), 'her-space')
  const space = spaceOf()
  function prepareWorkspace (workspace) {
    const dir = path.join(workspace, 'her-space')
    fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(path.join(dir, '旧稿.md'))) fs.writeFileSync(path.join(dir, '旧稿.md'), '# 旧稿\n\n窗台上的灰。\n', 'utf8')
  }
  prepareWorkspace(workspaceOf())
  let clock = opt.now || T
  const counters = { model: 0, started: 0, sleep: 0, fileViews: 0 }
  const stage = stubStage()
  stage.start = () => { counters.started++ }
  stage.fileView = () => { counters.fileViews++; if (opt.onFileView) opt.onFileView() }
  const logs = []
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage,
    llm: {
      chatStreamAuto: async () => { counters.model++; return { content: '写了一点。' } },
      chatOnce: async () => { counters.model++; return '翻到以前写的一段。' }
    },
    llmCfg: () => ({ baseUrl: 'x', apiKey: 'k', model: 'm' }),
    wsDir: workspaceOf,
    spaceDir: spaceOf,
    tastes: () => [],
    sharedBlock: () => '',
    say: async () => ({ speech: false, seq: 1 }),
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => clock,
    sleep: async ms => { counters.sleep++; if (opt.onSleep) await opt.onSleep(ms) },
    pickScene: () => opt.scene || 'files',
    userBusy: () => !!opt.busyFn && opt.busyFn(),
    roleId: () => opt.roleOf ? opt.roleOf() : opt.roleId || 'A',
    activity,
    projects: () => opt.projects ? opt.projects() : null,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  return { ws, space, runner, counters, logs, prepareWorkspace, advance (ms) { clock += ms } }
}

/* ---------------- 1. E19 重写：真路径、真断言 ---------------- */

test('R7-1 E19（修正版）：ledger 用统一接口定位、文件必须存在、大小有上限', async () => {
  const ws = tmp()
  const w = makeRunner({ ws })
  for (let i = 0; i < 10; i++) { w.advance(30 * 60 * 1000); await w.runner.runSession() }

  const ledger = activity.ledgerFile(ws)
  assert.ok(ledger, 'ledgerFile 给出了真实路径')
  assert.ok(fs.existsSync(ledger), '跑完十场后 ledger 必须存在（旧写法在这里会静默跳过）')
  const size = fs.statSync(ledger).size
  assert.ok(size > 0, 'ledger 里有真事件')
  assert.ok(size <= LEDGER_MAX_BYTES + 4096, '大小为轮转上限附近：' + size)

  const cur = activity.current(ws)
  assert.ok(cur && cur.activityId, '只有一份当前投影')
  const dir = path.dirname(ledger)
  const ledgerLike = fs.readdirSync(dir).filter((f) => /^ledger/.test(f))
  assert.ok(ledgerLike.length >= 1, '活动目录里就是 ledger 那些文件：' + ledgerLike.join(','))
  assert.ok(w.logs.filter((m) => /场景完成/.test(m)).length >= 8, '十场真的跑完了')
})

/* ---------------- 2. 轮转：真跑到阈值 ---------------- */

test('R7-2 轮转：写到阈值以上会归档，旧历史不丢、当前文件不无限长', () => {
  const ws = tmp()
  const started = activity.begin({ dir: ws, kind: 'write', why: 'rotation-test' })
  const id = started.activityId   // begin 返回整份投影，不是 id 字符串
  /* 每条 step 的 text 限 160 字左右，写 4000 次足够越过 512KB */
  const big = '灰'.repeat(120)
  for (let i = 0; i < 4000; i++) {
    activity.step(id, { dir: ws, text: big + i, nextStep: '继续' })
  }
  activity.finish(id, { dir: ws, status: 'done', text: '收尾' })

  const ledger = activity.ledgerFile(ws)
  assert.ok(fs.existsSync(ledger), '当前 ledger 存在')
  const nowSize = fs.statSync(ledger).size
  assert.ok(nowSize < 2 * LEDGER_MAX_BYTES, '当前文件被轮转过，不是 4 倍膨胀：' + nowSize)

  const dir = path.dirname(ledger)
  const olds = fs.readdirSync(dir).filter((f) => /^ledger\.old-/.test(f))
  assert.ok(olds.length >= 1, '归档文件真的出现了：' + olds.join(','))
  const oldSize = olds.reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0)
  assert.ok(oldSize > 0, '归档里有历史内容（不是空壳）')
  assert.ok(oldSize + nowSize >= 4000 * 100, '历史总量还在（轮转不是删除）')

  /* 当前状态仍可读，且 recent 还能给出事件 */
  const cur = activity.current(ws)
  assert.ok(cur && cur.status === 'done')
  const rows = activity.recent({ dir: ws, since: T - DAY, limit: 50 })
  assert.ok(Array.isArray(rows) && rows.length > 0, '轮转后 recent 仍可读')
})

/* ---------------- 3. 长周期虚拟回放：失败/取消/切角色都有 ---------------- */

test('R7-3 虚拟 72 小时回放：活动账本、偏好条目、在途轮次都不膨胀', async () => {
  const ws = tmp()
  const scopes = { A: path.join(ws, 'role-a'), B: path.join(ws, 'role-b') }
  let busy = false, role = 'A', interruptNextSleep = false, failNextFileView = false
  const w = makeRunner({ ws, wsOf: () => scopes[role], roleOf: () => role,
    busyFn: () => busy,
    onSleep: () => { if (interruptNextSleep) { interruptNextSleep = false; busy = true } },
    onFileView: () => { if (failNextFileView) { failNextFileView = false; throw new Error('fixture stage-file-view-unavailable') } } })
  w.prepareWorkspace(scopes.B)
  chatLife.rebind({ now: () => T, log: () => { } })
  /* 偏好反复表达 60 次（同一作用面）：条目数必须被 MAX_ITEMS 压住 */
  for (let i = 0; i < 60; i++) {
    const items = pref.load(scopes.A).items
    const got = pref.extract('以后一直少提醒我', { items, now: T + i * 1000 })
    for (const it of got) pref.apply(scopes.A, it, { now: T + i * 1000 })
  }
  assert.ok(pref.load(scopes.A).items.length <= pref.MAX_ITEMS, '偏好条目有上限')

  let scenes = 0
  let failures = 0
  let cancels = 0
  for (let h = 0; h < 72; h++) {
    w.advance(60 * 60 * 1000)
    /* 每 6 小时切一次角色（活动写回原角色那边，不串账） */
    role = Math.floor(h / 6) % 2 === 0 ? 'A' : 'B'
    const activeWs = scopes[role], inactiveWs = scopes[role === 'A' ? 'B' : 'A']
    const inactiveFile = activity.currentFile(inactiveWs)
    const inactiveBefore = fs.existsSync(inactiveFile) ? fs.readFileSync(inactiveFile, 'utf8') : null
    const beforeCount = w.runner.status().today
    /* 每 5 场在真实场景开始后的首个 sleep 触发「他开口」；忙前拒启动不是暂停。 */
    if (h % 5 === 0) {
      interruptNextSleep = true
      await w.runner.runSession()
      const turn = chatLife.begin('assistant')
      const c = activity.current(activeWs)
      assert.equal(c.status, 'paused')
      assert.equal(c.pauseWhy, 'user-talking')
      assert.equal(w.runner.status().today, beforeCount, '在途暂停不登记完成')
      cancels++
      chatLife.end(turn, h % 10 === 0 ? 'cancelled' : 'done')
      busy = false
    } else if (h % 7 === 0) {
      /* 在真实 fileView 边界注入宿主错误；quickLine 是可失败的可选自语，不能假装它使读文件失败。 */
      failNextFileView = true
      await w.runner.runSession()
      const c = activity.current(activeWs)
      assert.equal(c.status, 'paused')
      assert.equal(c.pauseWhy, 'interrupted')
      assert.equal(w.runner.status().today, beforeCount, '宿主失败不登记完成')
      assert.equal(failNextFileView, false, '故障确实到达生产fileView边界')
      failures++
    } else {
      await w.runner.runSession()
      assert.equal(activity.current(activeWs).status, 'done')
    }
    scenes++
    const current = activity.current(activeWs)
    assert.equal(current.roleId, role)
    assert.equal(current.workspace, activeWs)
    const inactiveAfter = fs.existsSync(inactiveFile) ? fs.readFileSync(inactiveFile, 'utf8') : null
    assert.equal(inactiveAfter, inactiveBefore, '切角后只写本场冻结的角色工作区')
  }
  assert.equal(scenes, 72)
  assert.equal(w.counters.started, 72, '72次都实际进入了场景')
  assert.equal(cancels, 15, '15次真实在途让位')
  assert.equal(failures, 8, '8次真实宿主失败')

  /* 账本有上限 */
  for (const [owner, dir] of Object.entries(scopes)) {
    const ledger = activity.ledgerFile(dir)
    assert.ok(fs.existsSync(ledger), owner + '有自己的账本')
    assert.ok(fs.statSync(ledger).size <= LEDGER_MAX_BYTES + 4096, '72 小时后 ledger 仍在轮转上限内')
    assert.equal(fs.readdirSync(path.dirname(ledger)).filter(f => f === 'current.json').length, 1, '每角色单份当前投影')
    const rows = activity.recent({ dir, limit: 10000 })
    assert.ok(rows.length > 0)
    assert.ok(rows.every(row => row.roleId === owner && row.workspace === dir), '真实角色身份与工作区没有串账')
  }
  /* 在途轮次全部释放 */
  assert.equal(chatLife.busy(), false, '长跑结束时没有泄漏的在途轮次')
  assert.equal(chatLife.pending().length, 0)
  /* 偏好条目仍在上限内 */
  assert.ok(pref.load(scopes.A).items.length <= pref.MAX_ITEMS)
  assert.equal(pref.load(scopes.B).items.length, 0, 'A的相处偏好不写入B')
  /* 没有因为失败把活动记成完成（抽查最后一条） */
  const cur = activity.current(scopes[role])
  assert.ok(['done', 'paused', 'abandoned'].includes(cur.status))
})

/* ---------------- 4. 性能：可复现的测量 ---------------- */

test('R7-4 性能实测：每场模型调用次数、让位耗时、取消残留', async () => {
  const ws = tmp()
  let busy = false, interruptNextSleep = false
  const w = makeRunner({ ws, busyFn: () => busy,
    onSleep: () => { if (interruptNextSleep) { interruptNextSleep = false; busy = true } } })
  const space = path.join(ws, 'her-space')

  /* ① 每场模型调用次数（files 场：quickLine 1 次；不许重复生成） */
  const before = w.counters.model
  await w.runner.runSession()
  const callsPerScene = w.counters.model - before
  assert.ok(callsPerScene <= 2, '一场最多 2 次模型调用（实际 ' + callsPerScene + '）')

  /* ② 已经忙时不新开活动、更不能把上一场done改成paused。 */
  const completed = fs.readFileSync(activity.currentFile(ws), 'utf8')
  const completedLedger = fs.readFileSync(activity.ledgerFile(ws), 'utf8')
  const startedBefore = w.counters.started, modelBefore = w.counters.model
  busy = true
  await w.runner.runSession()
  assert.equal(fs.readFileSync(activity.currentFile(ws), 'utf8'), completed)
  assert.equal(fs.readFileSync(activity.ledgerFile(ws), 'utf8'), completedLedger)
  assert.equal(w.counters.started, startedBefore)
  assert.equal(w.counters.model, modelBefore)
  busy = false

  /* ③ 真实开账后再在首个500ms sleep触发busy，量在途暂停链；无真实计时等待。 */
  const t0 = process.hrtime.bigint()
  interruptNextSleep = true
  await w.runner.runSession()
  const t1 = process.hrtime.bigint()
  const pauseMs = Number(t1 - t0) / 1e6
  assert.equal(activity.current(ws).status, 'paused')
  assert.equal(activity.current(ws).pauseWhy, 'user-talking')
  assert.equal(w.counters.started, startedBefore + 1, '真正开始了一场才可能暂停')
  assert.ok(pauseMs < 2000, '让位链路耗时 ' + pauseMs.toFixed(1) + 'ms（不阻塞事件循环）')
  busy = false

  /* ④ 暂停残留：未完成的新场不写完成；聊完以同一activityId续接。 */
  const paused = activity.current(ws)
  assert.equal(paused.status, 'paused', '取消/打断只算暂停，不算完成')
  assert.ok(!paused.artifactRef || paused.depth !== 'written', '没有登记成「写完了」')
  const filesAfter = fs.readdirSync(space).filter((f) => /\.tmp-w$/.test(f))
  assert.equal(filesAfter.length, 0, '没有残留临时文件')
  const completedCount = w.runner.status().today
  assert.equal(w.runner.resumeSoon('chat-done'), true)
  await w.runner.runSession()
  assert.equal(activity.current(ws).activityId, paused.activityId)
  assert.equal(activity.current(ws).status, 'done')
  assert.equal(w.runner.status().today, completedCount + 1)

  /* ⑤ 资源：这些尝试结束后activity目录不随场次增长。 */
  const dir = path.dirname(activity.ledgerFile(ws))
  assert.ok(fs.readdirSync(dir).length <= 6, '活动目录文件数稳定：' + fs.readdirSync(dir).join(','))

  console.log('[perf] 每场模型调用=' + callsPerScene + '，让位链路=' + pauseMs.toFixed(1) + 'ms，' +
    '临时文件残留=0，活动目录文件数=' + fs.readdirSync(dir).length)
})

test('R7-5 性能：聊天生命周期本身的成本（不随历史增长）', () => {
  const life = chatLife.create({ now: () => T, log: () => { } })
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < 5000; i++) {
    const id = life.begin('assistant')
    life.end(id, 'done')
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  assert.equal(life.busy(), false)
  assert.ok(ms < 200, '5000 轮 begin/end 用时 ' + ms.toFixed(1) + 'ms（没有随轮次增长的累积结构）')
  console.log('[perf] 5000 轮 begin/end=' + ms.toFixed(1) + 'ms')
})

test('R7-6 真实运行时长观察（与虚拟 72h 回放分开报告）：资源不持续增长', async () => {
  /* 这是**真的挂钟时间**，不是虚拟时钟：3 秒里真跑 20+ 场，量内存/句柄/监听器。
     虚拟回放（R7-3）回答「跨几天账本会不会膨胀」，这一条回答「真跑着会不会漏」。 */
  const ws = tmp()
  const w = makeRunner({ ws })
  const snap = () => ({
    heap: process.memoryUsage().heapUsed,
    handles: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : -1,
    listeners: process.listenerCount('beforeExit') + process.listenerCount('exit') + process.listenerCount('uncaughtException')
  })
  const t0 = Date.now()
  const a = snap()
  let sessions = 0
  while (Date.now() - t0 < 3000) {
    await w.runner.runSession()
    sessions++
    await new Promise((r) => setTimeout(r, 60))
  }
  const b = snap()
  const secs = (Date.now() - t0) / 1000
  const heapMB = (b.heap - a.heap) / 1024 / 1024
  console.log('[perf] 真实运行 ' + secs.toFixed(1) + 's / ' + sessions + ' 场：堆增长 ' +
    heapMB.toFixed(1) + 'MB，句柄 ' + a.handles + '→' + b.handles + '，监听器 ' + a.listeners + '→' + b.listeners)
  assert.ok(sessions >= 15, '3 秒内至少跑 15 场（真实运行，不是虚拟时钟）')
  assert.ok(heapMB < 40, '堆增长 ' + heapMB.toFixed(1) + 'MB 不应持续膨胀')
  if (a.handles >= 0) assert.ok(b.handles - a.handles <= 3, '活动句柄不随场次增长')
  assert.equal(b.listeners - a.listeners, 0, '监听器不随场次增长')
  const files = fs.readdirSync(activity.ledgerFile(ws).replace(/[^\\/]+$/, ''))
  assert.ok(files.length <= 4, '活动目录文件数不随场次增长：' + files.join(','))
})
